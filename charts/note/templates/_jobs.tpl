{{/*
Pod templates of the bootstrap Jobs. Defined here so that a Job's name can carry a hash of its own
pod template (note.jobName), and so the service-tokens Job and its Role can name the plugins-sync
Job they wait for.

Every container is the server image with a different command; uid 1000 restated, nothing writable
but /tmp. Each step is safe to run again.
*/}}

{{- define "note.job.ensureBucket.pod" -}}
metadata:
  labels:
    {{- include "note.bootstrapPodLabels" . | nindent 4 }}
  {{- with include "note.podAnnotations" (list . nil) }}
  annotations:
    {{- . | nindent 4 }}
  {{- end }}
spec:
  restartPolicy: OnFailure
  {{- include "note.imagePullSecrets" . | nindent 2 }}
  {{- include "note.scheduling" . | nindent 2 }}
  initContainers:
    {{- include "note.waitContainer" (dict "root" . "name" "wait-rustfs" "args" (list "tcp" "note-rustfs" "9000")) | nindent 4 }}
  containers:
    - name: ensure-bucket
      {{- include "note.imageFields" (list . "server") | nindent 6 }}
      command: ["node", "packages/server/dist/cli/ensure-bucket.js"]
      {{- include "note.containerSecurityContext" 1000 | nindent 6 }}
      env:
        {{- include "note.dataEnv" . | nindent 8 }}
        {{- include "note.storageEnv" . | nindent 8 }}
        # The CLI loads the whole config, which insists on these whether or not it uses them.
        {{- include "note.secretEnv" (list . (list "AUTH_SECRET" "S3_ACCESS_KEY_ID" "S3_SECRET_ACCESS_KEY" "REDIS_URL")) | nindent 8 }}
      volumeMounts:
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: tmp
      emptyDir:
        sizeLimit: 128Mi
    {{- include "note.scriptsVolume" . | nindent 4 }}
{{- end -}}

{{- define "note.job.ensureBucket.name" -}}
{{- include "note.jobName" (list . "ensure-bucket" (include "note.job.ensureBucket.pod" .)) -}}
{{- end -}}

{{- define "note.job.migrate.pod" -}}
metadata:
  labels:
    {{- include "note.bootstrapPodLabels" . | nindent 4 }}
  {{- with include "note.podAnnotations" (list . nil) }}
  annotations:
    {{- . | nindent 4 }}
  {{- end }}
spec:
  restartPolicy: OnFailure
  {{- include "note.imagePullSecrets" . | nindent 2 }}
  {{- include "note.scheduling" . | nindent 2 }}
  initContainers:
    {{- include "note.waitContainer" (dict "root" . "name" "wait-postgres" "args" (list "postgres") "db" true) | nindent 4 }}
  containers:
    # Once, rather than in every server replica racing the others.
    - name: migrate
      {{- include "note.imageFields" (list . "server") | nindent 6 }}
      command: ["node", "packages/server/dist/cli/migrate.js"]
      {{- include "note.containerSecurityContext" 1000 | nindent 6 }}
      env:
        {{- include "note.dataEnv" . | nindent 8 }}
        {{- include "note.secretEnv" (list . (list "AUTH_SECRET" "REDIS_URL")) | nindent 8 }}
      volumeMounts:
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: tmp
      emptyDir:
        sizeLimit: 128Mi
    {{- include "note.scriptsVolume" . | nindent 4 }}
{{- end -}}

{{- define "note.job.pluginsSync.pod" -}}
metadata:
  labels:
    {{- include "note.bootstrapPodLabels" . | nindent 4 }}
  {{- with include "note.podAnnotations" (list . nil) }}
  annotations:
    {{- . | nindent 4 }}
  {{- end }}
spec:
  restartPolicy: OnFailure
  # May read the plugin Deployments and the ensure-bucket Job, nothing else.
  serviceAccountName: note-bootstrap-wait
  {{- include "note.imagePullSecrets" . | nindent 2 }}
  {{- include "note.scheduling" . | nindent 2 }}
  initContainers:
    {{- include "note.waitContainer" (dict "root" . "name" "wait-migrations" "args" (list "migrations") "db" true) | nindent 4 }}
    # The bundle copy lives in the bucket (ADR 0233): installing a signed plugin copies it there first.
    {{- include "note.waitContainer" (dict "root" . "name" "wait-bucket" "args" (list "job" (include "note.job.ensureBucket.name" .)) "kube" true) | nindent 4 }}
    # Every plugin must be serving its new bundle before anything is re-pointed at it (ADR 0233).
    {{- include "note.waitContainer" (dict "root" . "name" "wait-plugins" "args" (prepend (include "note.pluginDeployments" . | fromJsonArray) "rollout") "kube" true) | nindent 4 }}
  containers:
    # Installs the first-party plugins and re-points installed ones at this build (bundles are
    # content-hashed, so a skipped sync is every container of that type 404ing). Publishes
    # plugin.changed on Redis, so running servers drop their container-type cache.
    - name: sync
      {{- include "note.imageFields" (list . "server") | nindent 6 }}
      command: ["node", "packages/server/dist/cli/sync-plugins.js"]
      {{- include "note.containerSecurityContext" 1000 | nindent 6 }}
      env:
        {{- include "note.dataEnv" . | nindent 8 }}
        # Where each plugin is installed from: its backend, or its static image (ADR 0233).
        - name: PLUGIN_URLS
          value: {{ include "note.pluginURLs" . | quote }}
        # The only key their builds may be signed with; each installation is pinned to it.
        - name: PLUGIN_PUBLISHER_KEY
          value: {{ .Values.pluginPublisherKey | quote }}
        # The bundle copy (ADR 0233): what this Job adopts, it copies into the store first.
        {{- include "note.storageEnv" . | nindent 8 }}
        {{- include "note.secretEnv" (list . (list "AUTH_SECRET" "REDIS_URL" "S3_ACCESS_KEY_ID" "S3_SECRET_ACCESS_KEY")) | nindent 8 }}
      volumeMounts:
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: tmp
      emptyDir:
        sizeLimit: 128Mi
    {{- include "note.scriptsVolume" . | nindent 4 }}
{{- end -}}

{{- define "note.job.pluginsSync.name" -}}
{{- include "note.jobName" (list . "plugins-sync" (include "note.job.pluginsSync.pod" .)) -}}
{{- end -}}

{{- define "note.job.serviceTokens.pod" -}}
{{- $backends := dict -}}
{{- range $name, $spec := (include "note.enabledPluginBackends" . | fromJson) -}}
{{- $_ := set $backends $name $spec.pluginId -}}
{{- end -}}
metadata:
  labels:
    {{- include "note.bootstrapPodLabels" . | nindent 4 }}
  {{- with include "note.podAnnotations" (list . nil) }}
  annotations:
    {{- . | nindent 4 }}
  {{- end }}
spec:
  restartPolicy: OnFailure
  serviceAccountName: note-bootstrap
  {{- include "note.imagePullSecrets" . | nindent 2 }}
  {{- include "note.scheduling" . | nindent 2 }}
  initContainers:
    # issueServiceToken looks the plugin row up, so the plugins have to be installed.
    {{- include "note.waitContainer" (dict "root" . "name" "wait-plugins-sync" "args" (list "job" (include "note.job.pluginsSync.name" .)) "kube" true) | nindent 4 }}
  containers:
    # Mints a token only for keys missing from the Secret: re-issuing would invalidate the token a
    # running backend holds. Rotation is deleting the key and upgrading.
    - name: tokens
      {{- include "note.imageFields" (list . "server") | nindent 6 }}
      command: ["node", "bootstrap/issue-service-tokens.mjs"]
      {{- include "note.containerSecurityContext" 1000 | nindent 6 }}
      env:
        {{- include "note.dataEnv" . | nindent 8 }}
        - name: TOKEN_SECRET_NAME
          value: note-plugin-service-tokens
        # From the same list that decides which Deployments exist: a backend without a key does
        # not fail this Job, it waits forever for its token.
        - name: PLUGIN_BACKENDS
          value: {{ toJson $backends | quote }}
        - name: NODE_EXTRA_CA_CERTS
          value: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
        - name: POD_NAMESPACE
          valueFrom:
            fieldRef:
              fieldPath: metadata.namespace
        # The token is sealed with the secret box, so this needs the server's key material.
        {{- include "note.secretEnv" (list . (list "AUTH_SECRET" "S3_ACCESS_KEY_ID" "S3_SECRET_ACCESS_KEY" "RENDER_SERVICE_TOKEN" "REDIS_URL")) | nindent 8 }}
        {{- include "note.optionalSecretEnv" (list . (list "SECRETS_KEY" "LLM_API_KEY" "FCM_SERVICE_ACCOUNT")) | nindent 8 }}
      volumeMounts:
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: tmp
      emptyDir:
        sizeLimit: 128Mi
    {{- include "note.scriptsVolume" . | nindent 4 }}
{{- end -}}

{{- define "note.job.seedAdmin.pod" -}}
metadata:
  labels:
    {{- include "note.bootstrapPodLabels" . | nindent 4 }}
  {{- with include "note.podAnnotations" (list . nil) }}
  annotations:
    {{- . | nindent 4 }}
  {{- end }}
spec:
  restartPolicy: OnFailure
  {{- include "note.imagePullSecrets" . | nindent 2 }}
  {{- include "note.scheduling" . | nindent 2 }}
  initContainers:
    {{- include "note.waitContainer" (dict "root" . "name" "wait-migrations" "args" (list "migrations") "db" true) | nindent 4 }}
  containers:
    # Idempotent: an existing account is left alone (or promoted to admin).
    - name: seed
      {{- include "note.imageFields" (list . "server") | nindent 6 }}
      command: ["node", "packages/server/dist/cli/seed-admin.js"]
      {{- include "note.containerSecurityContext" 1000 | nindent 6 }}
      env:
        {{- include "note.dataEnv" . | nindent 8 }}
        {{- include "note.secretEnv" (list . (list "AUTH_SECRET" "S3_ACCESS_KEY_ID" "S3_SECRET_ACCESS_KEY" "RENDER_SERVICE_TOKEN" "REDIS_URL" "SEED_ADMIN_EMAIL" "SEED_ADMIN_PASSWORD")) | nindent 8 }}
        {{- include "note.optionalSecretEnv" (list . (list "SECRETS_KEY" "LLM_API_KEY" "FCM_SERVICE_ACCOUNT")) | nindent 8 }}
      volumeMounts:
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: tmp
      emptyDir:
        sizeLimit: 128Mi
    {{- include "note.scriptsVolume" . | nindent 4 }}
{{- end -}}

{{- define "note.job.ensureBackupBucket.pod" -}}
metadata:
  labels:
    {{- include "note.bootstrapPodLabels" . | nindent 4 }}
  {{- with include "note.podAnnotations" (list . nil) }}
  annotations:
    {{- . | nindent 4 }}
  {{- end }}
spec:
  restartPolicy: OnFailure
  {{- include "note.imagePullSecrets" . | nindent 2 }}
  {{- include "note.scheduling" . | nindent 2 }}
  initContainers:
    {{- include "note.waitContainer" (dict "root" . "name" "wait-rustfs" "args" (list "tcp" "note-rustfs" "9000")) | nindent 4 }}
  containers:
    - name: ensure-backup-bucket
      image: {{ .Values.backup.rcloneImage | quote }}
      {{- include "note.containerSecurityContext" 65532 | nindent 6 }}
      command: ["rclone", "mkdir", "store:$(BUCKET)"]
      env:
        - name: BUCKET
          value: {{ .Values.backup.bucket | quote }}
        - name: RCLONE_CONFIG_STORE_TYPE
          value: s3
        - name: RCLONE_CONFIG_STORE_PROVIDER
          value: Other
        - name: RCLONE_CONFIG_STORE_ENDPOINT
          value: {{ include "note.s3Endpoint" . | quote }}
        - name: RCLONE_CONFIG_STORE_FORCE_PATH_STYLE
          value: "true"
        - name: RCLONE_CONFIG_STORE_ACCESS_KEY_ID
          valueFrom:
            secretKeyRef:
              name: {{ include "note.appSecretName" . }}
              key: S3_ACCESS_KEY_ID
        - name: RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY
          valueFrom:
            secretKeyRef:
              name: {{ include "note.appSecretName" . }}
              key: S3_SECRET_ACCESS_KEY
      volumeMounts:
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: tmp
      emptyDir:
        sizeLimit: 64Mi
    {{- include "note.scriptsVolume" . | nindent 4 }}
{{- end -}}
