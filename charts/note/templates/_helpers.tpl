{{/*
Names are fixed rather than derived from the release: the plugin images bake
`http://note-svc-<name>:<port>` into their manifests, and a cluster migrated from the OpenTofu
configuration keeps every name it had. One release per namespace.
*/}}

{{/* The release being deployed: image.tag, or the chart's appVersion. */}}
{{- define "note.revision" -}}
{{- .Values.image.tag | default .Chart.AppVersion -}}
{{- end -}}

{{/* Metadata labels. Not used on pod templates: version and chart labels there would restart
     redis and rustfs on every chart release. */}}
{{- define "note.labels" -}}
app.kubernetes.io/part-of: note
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ include "note.revision" . | quote }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- with .Values.commonLabels }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{/* Metadata labels plus the component name. (list $ "server") */}}
{{- define "note.componentLabels" -}}
{{ include "note.labels" (index . 0) }}
app.kubernetes.io/name: {{ index . 1 }}
{{- end -}}

{{/* The selector. Exactly what OpenTofu used, because a selector is immutable and an adopted
     Deployment or StatefulSet must keep it. */}}
{{- define "note.selectorLabels" -}}
app.kubernetes.io/name: {{ . }}
{{- end -}}

{{/* Pod template labels: stable across chart and image releases. (list $ "server") */}}
{{- define "note.podLabels" -}}
app.kubernetes.io/part-of: note
app.kubernetes.io/instance: {{ (index . 0).Release.Name }}
app.kubernetes.io/name: {{ index . 1 }}
{{- end -}}

{{- define "note.bootstrapLabels" -}}
{{ include "note.labels" . }}
app.kubernetes.io/component: bootstrap
{{- end -}}

{{- define "note.bootstrapPodLabels" -}}
app.kubernetes.io/part-of: note
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: bootstrap
{{- end -}}

{{/* ------------------------------------------------------------------------------------------
     Images
     ------------------------------------------------------------------------------------------ */}}

{{/* A Note image reference. (list $ "server")
     The digest is the image's own `digest` if set; otherwise the release's, from image.digests, but
     only while the image is deployed at the chart's appVersion: a digest is of one build, and kept
     beside another tag it would deploy the old build under the new name. */}}
{{- define "note.image" -}}
{{- $root := index . 0 -}}
{{- $name := index . 1 -}}
{{- $o := index ($root.Values.images | default dict) $name | default dict -}}
{{- $registry := $o.registry | default $root.Values.image.registry -}}
{{- $repository := $o.repository | default (printf "%s/%s" $root.Values.image.repository $name) -}}
{{- $tag := $o.tag | default (include "note.revision" $root) -}}
{{- $digest := $o.digest | default "" -}}
{{- if and (not $digest) (eq $tag $root.Chart.AppVersion) -}}
{{- $digest = index ($root.Values.image.digests | default dict) $name | default "" -}}
{{- end -}}
{{- $ref := printf "%s:%s" $repository $tag -}}
{{- if $registry -}}{{- $ref = printf "%s/%s" $registry $ref -}}{{- end -}}
{{- with $digest -}}{{- $ref = printf "%s@%s" $ref . -}}{{- end -}}
{{- $ref -}}
{{- end -}}

{{- define "note.pullPolicy" -}}
{{- $root := index . 0 -}}
{{- $o := index ($root.Values.images | default dict) (index . 1) | default dict -}}
{{- $o.pullPolicy | default $root.Values.image.pullPolicy -}}
{{- end -}}

{{/* `image:` and `imagePullPolicy:` lines for a Note container. (list $ "server") */}}
{{- define "note.imageFields" -}}
image: {{ include "note.image" . | quote }}
imagePullPolicy: {{ include "note.pullPolicy" . }}
{{- end -}}

{{- define "note.imagePullSecrets" -}}
{{- $names := list -}}
{{- range .Values.imagePullSecrets -}}
{{- if kindIs "string" . -}}{{- $names = append $names . -}}{{- else -}}{{- $names = append $names .name -}}{{- end -}}
{{- end -}}
{{- if .Values.registryCredentials.create -}}{{- $names = append $names .Values.registryCredentials.name -}}{{- end -}}
{{- with ($names | uniq) }}
imagePullSecrets:
{{- range . }}
  - name: {{ . }}
{{- end }}
{{- end -}}
{{- end -}}

{{/* nodeSelector and tolerations for every pod. */}}
{{- define "note.scheduling" -}}
{{- with .Values.nodeSelector }}
nodeSelector:
{{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations:
{{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/* podAnnotations, and a component's own over them, as YAML lines (empty when there are none).
     The chart's own restart levers are not anybody else's to set. (list $ $component.podAnnotations) */}}
{{- define "note.podAnnotations" -}}
{{- $a := merge (deepCopy (index . 1 | default dict)) ((index . 0).Values.podAnnotations | default dict) -}}
{{- with omit $a "note/revision" "note/secrets" }}{{ toYaml . }}{{ end -}}
{{- end -}}

{{/* The restricted container securityContext every Note container runs with. The uid is restated
     numerically because the images declare their USER by name, which the kubelet cannot check
     against runAsNonRoot. server/plugin backends 1000, render 1001, nginx 101, rclone 65532,
     redis 999, rustfs 10001. */}}
{{- define "note.containerSecurityContext" -}}
securityContext:
  runAsNonRoot: true
  runAsUser: {{ . }}
  runAsGroup: {{ . }}
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities:
    drop: ["ALL"]
  seccompProfile:
    type: RuntimeDefault
{{- end -}}

{{/* ------------------------------------------------------------------------------------------
     Addresses
     ------------------------------------------------------------------------------------------ */}}

{{- define "note.serverURL" -}}
http://note-server.{{ .Release.Namespace }}.svc.cluster.local:8080
{{- end -}}

{{/* Where the platform installs each first-party plugin from, as JSON {name: url} (ADR 0233): a
     plugin with a backend from that backend, which serves its bundle, and the rest from a static
     image each. A backend that is turned off is not installed. */}}
{{- define "note.pluginURLs" -}}
{{- $out := dict -}}
{{- range $name, $spec := (include "note.enabledPluginBackends" . | fromJson) -}}
{{- $_ := set $out $name (printf "http://note-svc-%s.%s.svc.cluster.local:%d" $name $.Release.Namespace (int $spec.port)) -}}
{{- end -}}
{{- range $name, $spec := (include "note.pluginStatics" . | fromYaml) -}}
{{- $_ := set $out $name (printf "http://note-plugin-%s.%s.svc.cluster.local" $name $.Release.Namespace) -}}
{{- end -}}
{{- toJson $out -}}
{{- end -}}

{{/* Every Deployment that serves a plugin's bundle, as a JSON list: what the sync Job waits for. */}}
{{- define "note.pluginDeployments" -}}
{{- $out := list -}}
{{- range $name, $spec := (include "note.enabledPluginBackends" . | fromJson) -}}
{{- $out = append $out (printf "note-svc-%s" $name) -}}
{{- end -}}
{{- range $name, $spec := (include "note.pluginStatics" . | fromYaml) -}}
{{- $out = append $out (printf "note-plugin-%s" $name) -}}
{{- end -}}
{{- toJson $out -}}
{{- end -}}

{{- define "note.s3Endpoint" -}}
http://note-rustfs.{{ .Release.Namespace }}.svc.cluster.local:9000
{{- end -}}

{{- define "note.publicHostIsIP" -}}
{{- if regexMatch "^[0-9]{1,3}(\\.[0-9]{1,3}){3}$" .Values.config.publicHost }}true{{ end -}}
{{- end -}}

{{- define "note.publicOrigin" -}}
{{- if .Values.config.publicOrigin -}}
{{- .Values.config.publicOrigin -}}
{{- else -}}
{{- ternary "https" "http" (ne .Values.tls.secretName "") }}://{{ .Values.config.publicHost -}}
{{- end -}}
{{- end -}}

{{/* ------------------------------------------------------------------------------------------
     Plugin backends — the only place they are enumerated. `env` is the prefix the SDK and the
     image's build argument use (excalidraw is DRAWING); `port` is baked into the plugin manifest
     as http://note-svc-<name>:<port>; `pluginId` is what a service token is minted for.
     ------------------------------------------------------------------------------------------ */}}
{{- define "note.pluginBackends" -}}
mail: { env: MAIL, port: 4311, pluginId: dev.note.mail }
rocketchat: { env: ROCKETCHAT, port: 4312, pluginId: dev.note.rocketchat }
mediawiki: { env: MEDIAWIKI, port: 4313, pluginId: dev.note.mediawiki }
literature: { env: LITERATURE, port: 4314, pluginId: dev.note.literature }
table: { env: TABLE, port: 4315, pluginId: dev.note.table }
excalidraw: { env: DRAWING, port: 4316, pluginId: dev.note.excalidraw }
calendar: { env: CALENDAR, port: 4317, pluginId: dev.note.calendar }
hylimo: { env: HYLIMO, port: 4318, pluginId: dev.note.hylimo }
{{- end -}}

{{/* The first-party plugins with no backend: each is a static image of its own, nginx serving its
     `dist/` (ADR 0233). The fixtures (`probe`, `disposable`) are not plugins and never deployed. */}}
{{- define "note.pluginStatics" -}}
chat: { pluginId: dev.note.chat }
directory: { pluginId: dev.note.directory }
document: { pluginId: dev.note.document }
file: { pluginId: dev.note.file }
workflow: { pluginId: dev.note.workflow }
{{- end -}}

{{/* The enabled backends, as JSON {name: spec}. */}}
{{- define "note.enabledPluginBackends" -}}
{{- $all := include "note.pluginBackends" . | fromYaml -}}
{{- $out := dict -}}
{{- range $name, $spec := $all -}}
{{- $v := index ($.Values.pluginServices | default dict) $name | default dict -}}
{{- if (hasKey $v "enabled" | ternary $v.enabled true) -}}{{- $_ := set $out $name $spec -}}{{- end -}}
{{- end -}}
{{- toJson $out -}}
{{- end -}}

{{/* What one backend needs beyond the common set. The allowlists belong on the plugin service,
     the process that makes the outbound call; set on the server they did nothing. */}}
{{- define "note.pluginServiceEnv" -}}
{{- $root := index . 0 -}}
{{- $name := index . 1 -}}
{{- $v := index $root.Values.pluginServices $name | default dict -}}
{{- if eq $name "calendar" }}
- name: CALENDAR_TIMEZONE
  value: {{ $v.timezone | default "" | quote }}
- name: CALENDAR_LOCALE
  value: {{ $v.locale | default "" | quote }}
{{- else if eq $name "literature" }}
- name: LITERATURE_CONTACT
  value: {{ $v.contact | default "" | quote }}
{{- else if eq $name "mediawiki" }}
- name: MEDIAWIKI_ALLOWED_HOSTS
  value: {{ $v.allowedHosts | default "" | quote }}
{{- else if eq $name "rocketchat" }}
- name: ROCKETCHAT_ALLOWED_HOSTS
  value: {{ $v.allowedHosts | default "" | quote }}
{{- end }}
{{- end -}}

{{/* ------------------------------------------------------------------------------------------
     Secrets
     ------------------------------------------------------------------------------------------ */}}

{{- define "note.appSecretName" -}}
{{- .Values.secrets.existingSecret | default "note-app" -}}
{{- end -}}

{{- define "note.backupSecretName" -}}
{{- .Values.backup.existingSecret | default "note-backup" -}}
{{- end -}}

{{/* Where and how barman-cloud writes the WAL archive and base backups: the plugin's ObjectStore
     configuration and the Cluster's in-tree barmanObjectStore are the same type. */}}
{{- define "note.barmanObjectStore" -}}
{{- $b := .Values.backup -}}
destinationPath: {{ printf "s3://%s/postgres" $b.bucket | quote }}
endpointURL: {{ $b.endpointURL | default (include "note.s3Endpoint" .) | quote }}
s3Credentials:
  accessKeyId:
    name: {{ include "note.backupSecretName" . }}
    key: ACCESS_KEY_ID
  secretAccessKey:
    name: {{ include "note.backupSecretName" . }}
    key: SECRET_ACCESS_KEY
# gzip over snappy: written once, read on the worst day; size matters more than speed.
wal:
  compression: gzip
  maxParallel: 2
data:
  compression: gzip
  jobs: 1
{{- end -}}

{{/* A value given in values.yaml, else the one already in the cluster, else a new random one.
     (list given existingData key length keepExisting) */}}
{{- define "note.keepOrGenerate" -}}
{{- $given := index . 0 -}}
{{- $old := index . 1 -}}
{{- $key := index . 2 -}}
{{- if $given -}}
{{- $given -}}
{{- else if and (index . 4) (hasKey $old $key) (index $old $key) -}}
{{- index $old $key | b64dec -}}
{{- else -}}
{{- randAlphaNum (index . 3) -}}
{{- end -}}
{{- end -}}

{{/* The plaintext content of note-app, as JSON. Computed once per render and cached, so the Secret
     and every checksum see the same generated values. A generated value is reused from the live
     Secret unless its rotation lever changed; a Secret without the lever annotation (one OpenTofu
     made) counts as unchanged, so adopting it rotates nothing. */}}
{{- define "note.appSecretData" -}}
{{- if not (hasKey .Values "__noteAppSecret") -}}
{{- $s := .Values.secrets -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace "note-app" | default dict -}}
{{- $old := $existing.data | default dict -}}
{{- $ann := ($existing.metadata | default dict).annotations | default dict -}}
{{- $s3Keep := or (not (hasKey $ann "note/s3-credential-rotation")) (eq (index $ann "note/s3-credential-rotation") (toString $s.s3CredentialRotation)) -}}
{{- $redisKeep := or (not (hasKey $ann "note/redis-credential-rotation")) (eq (index $ann "note/redis-credential-rotation") (toString $s.redisCredentialRotation)) -}}
{{- $d := dict -}}
{{- $_ := set $d "AUTH_SECRET" (include "note.keepOrGenerate" (list $s.authSecret $old "AUTH_SECRET" 64 true)) -}}
{{- $_ := set $d "S3_ACCESS_KEY_ID" (include "note.keepOrGenerate" (list $s.s3AccessKeyId $old "S3_ACCESS_KEY_ID" 24 $s3Keep)) -}}
{{- $_ := set $d "S3_SECRET_ACCESS_KEY" (include "note.keepOrGenerate" (list $s.s3SecretAccessKey $old "S3_SECRET_ACCESS_KEY" 48 $s3Keep)) -}}
{{- $_ := set $d "RENDER_SERVICE_TOKEN" (include "note.keepOrGenerate" (list "" $old "RENDER_SERVICE_TOKEN" 48 true)) -}}
{{- $redis := include "note.keepOrGenerate" (list "" $old "REDIS_PASSWORD" 48 $redisKeep) -}}
{{- $_ := set $d "REDIS_PASSWORD" $redis -}}
{{- /* Alphanumeric, so it needs no percent-encoding inside the URL. */ -}}
{{- $_ := set $d "REDIS_URL" (printf "redis://:%s@note-redis.%s.svc.cluster.local:6379" $redis .Release.Namespace) -}}
{{- with $s.secretsKey }}{{- $_ := set $d "SECRETS_KEY" . -}}{{- end -}}
{{- with .Values.llm.apiKey }}{{- $_ := set $d "LLM_API_KEY" . -}}{{- end -}}
{{- with .Values.fcm.serviceAccount }}{{- $_ := set $d "FCM_SERVICE_ACCOUNT" . -}}{{- end -}}
{{- if .Values.seedAdmin.email -}}
{{- $_ := set $d "SEED_ADMIN_EMAIL" .Values.seedAdmin.email -}}
{{- $_ := set $d "SEED_ADMIN_PASSWORD" (.Values.seedAdmin.password | default "") -}}
{{- end -}}
{{- $_ := set .Values "__noteAppSecret" $d -}}
{{- end -}}
{{- index .Values "__noteAppSecret" | toJson -}}
{{- end -}}

{{/* A checksum of the credential material in the app Secret, stamped on every pod that reads it:
     a secretKeyRef reaches a pod only at start, so a changed credential must restart its holders. */}}
{{- define "note.appSecretChecksum" -}}
{{- if .Values.secrets.existingSecret -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace .Values.secrets.existingSecret | default dict -}}
{{- $existing.data | default dict | toJson | sha256sum -}}
{{- else -}}
{{- include "note.appSecretData" . | sha256sum -}}
{{- end -}}
{{- end -}}

{{/* The S3 pair as plaintext, for the backup Secret: from note-app's data, or read from an
     existing Secret. */}}
{{- define "note.s3Credentials" -}}
{{- if .Values.secrets.existingSecret -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace .Values.secrets.existingSecret | default dict -}}
{{- $data := $existing.data | default dict -}}
{{- dict "id" (index $data "S3_ACCESS_KEY_ID" | default "" | b64dec) "secret" (index $data "S3_SECRET_ACCESS_KEY" | default "" | b64dec) | toJson -}}
{{- else -}}
{{- $d := include "note.appSecretData" . | fromJson -}}
{{- dict "id" $d.S3_ACCESS_KEY_ID "secret" $d.S3_SECRET_ACCESS_KEY | toJson -}}
{{- end -}}
{{- end -}}

{{/* ------------------------------------------------------------------------------------------
     Environment
     ------------------------------------------------------------------------------------------ */}}

{{- define "note.secretEnv" -}}
{{- $root := index . 0 -}}
{{- range (index . 1) }}
- name: {{ . }}
  valueFrom:
    secretKeyRef:
      name: {{ include "note.appSecretName" $root }}
      key: {{ . }}
{{- end }}
{{- end -}}

{{/* Keys that are absent rather than empty when unset: the server reads "absent" as "derive" or
     "not available", which is the decision; an empty string would reach it by accident. */}}
{{- define "note.optionalSecretEnv" -}}
{{- $root := index . 0 -}}
{{- range (index . 1) }}
- name: {{ . }}
  valueFrom:
    secretKeyRef:
      name: {{ include "note.appSecretName" $root }}
      key: {{ . }}
      optional: true
{{- end }}
{{- end -}}

{{/* Refuses a postgres.imageName the running Cluster cannot be moved to. CloudNativePG starts a major
     upgrade as soon as the image names a higher version, so without this a release that raises the
     chart's default would upgrade every database it is applied to: with no backup asked for, onto
     another Debian release (which pg_upgrade across images does not support), and with the new
     database's log written over the old one's archive. Nothing to compare with on a first install, or
     where the chart is rendered without a cluster. */}}
{{- define "note.checkPostgresImage" -}}
{{- $image := .Values.postgres.imageName -}}
{{- if and .Values.backup.enabled (eq .Values.backup.method "barmanObjectStore") (regexMatch "-(standard|minimal)-" $image) -}}
{{- fail (printf "postgres.imageName %s has no barman-cloud in it, which backup.method barmanObjectStore runs. Use the -system- image of the same version, or backup.method plugin." $image) -}}
{{- end -}}
{{- $live := dict -}}
{{- if .Capabilities.APIVersions.Has "postgresql.cnpg.io/v1" -}}
{{- $live = lookup "postgresql.cnpg.io/v1" "Cluster" .Release.Namespace "note-pg" | default dict -}}
{{- end -}}
{{- $running := dig "spec" "imageName" "" $live -}}
{{- $from := include "note.postgresMajor" $running -}}
{{- $to := include "note.postgresMajor" $image -}}
{{- if and $from $to (ne $from $to) -}}
{{- $stay := printf "To stay on it, set postgres.imageName to %s." $running -}}
{{- $read := "See \"Upgrading PostgreSQL\" in the chart's README." -}}
{{- if lt (int $to) (int $from) -}}
{{- fail (printf "The database runs PostgreSQL %s and cannot go back to %s. %s" $from $to $stay) -}}
{{- end -}}
{{- if ne (.Values.postgres.majorUpgrade | toString) $to -}}
{{- fail (printf "The database runs PostgreSQL %s and postgres.imageName is PostgreSQL %s. %s To upgrade, set postgres.majorUpgrade to \"%s\". %s" $from $to $stay $to $read) -}}
{{- end -}}
{{- if ne (include "note.postgresDebian" $running) (include "note.postgresDebian" $image) -}}
{{- fail (printf "PostgreSQL cannot be upgraded from %s to %s in one step: the images are on different Debian releases (%s and %s). Move to %s's Debian release on PostgreSQL %s first. %s" $running $image (include "note.postgresDebian" $running) (include "note.postgresDebian" $image) $image $from $read) -}}
{{- end -}}
{{- if .Values.backup.enabled -}}
{{- $archive := dig "spec" "backup" "barmanObjectStore" "serverName" "" $live -}}
{{- range (dig "spec" "plugins" (list) $live) -}}
{{- if eq .name "barman-cloud.cloudnative-pg.io" -}}
{{- $archive = dig "parameters" "serverName" "" . -}}
{{- end -}}
{{- end -}}
{{- if eq ($archive | default "note-pg") (.Values.backup.serverName | default "note-pg") -}}
{{- fail (printf "Upgrading PostgreSQL to %s needs a new backup.serverName, for example note-pg-%s: under the same name the new database would write over the backups of the old one. %s" $to $to $read) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* The major version in a CloudNativePG image's tag, or nothing for an image that does not say. */}}
{{- define "note.postgresMajor" -}}
{{- regexFind ":[0-9]+" . | trimPrefix ":" -}}
{{- end -}}

{{/* The Debian release of a CloudNativePG image. A tag without one is the old kind, built on bullseye. */}}
{{- define "note.postgresDebian" -}}
{{- regexFind "bullseye|bookworm|trixie" . | default "bullseye" -}}
{{- end -}}

{{- define "note.databaseURLEnv" -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
{{- if .Values.postgres.enabled }}
      # Written by CloudNativePG; points at the read-write Service, so a failover changes nothing here.
      name: note-pg-app
      key: uri
{{- else }}
      name: {{ required "externalDatabase.existingSecret is required when postgres.enabled is false" .Values.externalDatabase.existingSecret }}
      key: {{ .Values.externalDatabase.existingSecretKey | default "uri" }}
{{- end }}
{{- end -}}

{{/* What everything that touches the database gets: the server and the bootstrap Jobs.
     NODE_ENV=production also keeps the e2e fixture plugins out of plugins-sync. */}}
{{- define "note.dataEnv" -}}
- name: NODE_ENV
  value: production
- name: LOG_LEVEL
  value: {{ .Values.config.logLevel | quote }}
{{ include "note.databaseURLEnv" . }}
{{- end -}}

{{/* Shared with the bucket Job: a Job pointed at another endpoint or bucket would succeed and
     provision nothing. */}}
{{- define "note.storageEnv" -}}
- name: S3_ENDPOINT
  value: {{ include "note.s3Endpoint" . | quote }}
- name: S3_BUCKET
  value: {{ .Values.s3.bucket | quote }}
- name: S3_REGION
  value: us-east-1
- name: S3_FORCE_PATH_STYLE
  value: "true"
{{- end -}}

{{/* ------------------------------------------------------------------------------------------
     Bootstrap ordering
     ------------------------------------------------------------------------------------------ */}}

{{/* An init container that waits for one precondition (files/wait-for.mjs).
     (dict "root" $ "name" "wait-migrations" "args" (list "migrations") "db" true "kube" false) */}}
{{- define "note.waitContainer" -}}
{{- $root := .root -}}
- name: {{ .name }}
  {{- include "note.imageFields" (list $root "server") | nindent 2 }}
  command: ["node", "/note-scripts/wait-for.mjs"]
  args: {{ toJson .args }}
  {{- include "note.containerSecurityContext" 1000 | nindent 2 }}
  env:
    - name: LOG_LEVEL
      value: {{ $root.Values.config.logLevel | quote }}
  {{- if .db }}
    {{- include "note.databaseURLEnv" $root | nindent 4 }}
  {{- end }}
  {{- if .kube }}
    # The API server is reached with the pod's own credentials, verified against its CA.
    - name: NODE_EXTRA_CA_CERTS
      value: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
    - name: POD_NAMESPACE
      valueFrom:
        fieldRef:
          fieldPath: metadata.namespace
  {{- end }}
  resources:
    {{- toYaml $root.Values.bootstrap.waitResources | nindent 4 }}
  volumeMounts:
    - name: note-scripts
      mountPath: /note-scripts
      readOnly: true
{{- end -}}

{{- define "note.scriptsVolume" -}}
- name: note-scripts
  configMap:
    name: note-bootstrap-scripts
{{- end -}}

{{/* A Job name: `note-<step>-<tag>-<hash>`. The tag says which release it belongs to; the hash of
     the pod template makes any change a new Job, since a Job's template cannot be updated in place.
     (list $ "migrate" $podTemplate) */}}
{{- define "note.jobName" -}}
{{- $root := index . 0 -}}
{{- $suffix := regexReplaceAll "[^a-z0-9]+" (lower (include "note.revision" $root)) "-" | trunc 20 | trimAll "-" -}}
{{- printf "note-%s-%s-%s" (index . 1) $suffix (index . 2 | sha256sum | trunc 8) | trunc 63 -}}
{{- end -}}

{{/* Spec fields every bootstrap Job shares. */}}
{{- define "note.jobSpec" -}}
backoffLimit: {{ .backoffLimit }}
{{- with .root.Values.bootstrap.ttlSecondsAfterFinished }}
ttlSecondsAfterFinished: {{ . }}
{{- end }}
{{- end -}}
