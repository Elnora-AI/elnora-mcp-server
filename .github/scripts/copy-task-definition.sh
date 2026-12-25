#!/usr/bin/env bash
# The service's settings are kept in the one ACTIVE revision of prod-mcp-server-template,
# outside this repository. This script copies that revision into prod-mcp-server with the
# image this run built, and checks what was stored before the service is pointed at it.
#
#   copy-task-definition.sh --check        read-only: the template can be copied
#   copy-task-definition.sh <image>        register the copy; <image> is
#                                          $AWS_ECR_REGISTRY/elnora-mcp-server@sha256:<64 hex>
#
# This repository's logs are public: it prints ARNs and the image only, never a setting,
# who registered the template, or an AWS error message (which can quote a setting).
set -euo pipefail
FAMILY=prod-mcp-server
TEMPLATE=$FAMILY-template
REGION=${AWS_REGION:?AWS_REGION is not set}
DEPLOY_ROLE=${AWS_ROLE_ARN:?AWS_ROLE_ARN is not set}
DEPLOY_ROLE=${DEPLOY_ROLE##*/}
WAIT_SECONDS=${WAIT_SECONDS:-10}
AWS_SET='del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities, .registeredAt, .registeredBy, .deregisteredAt, .deleteRequestedAt)'

fail() { echo "::error::$*"; exit 1; }
# AWS error messages go to this file; only their code, such as (AccessDeniedException), is printed.
err=$(mktemp)
code() { grep -oE '\([A-Za-z]+\)' "$err" | head -n 1 || true; }

IMAGE_REF=${1:-}
if [ "$IMAGE_REF" != --check ]; then
  REPOSITORY=${AWS_ECR_REGISTRY:?AWS_ECR_REGISTRY is not set}/elnora-mcp-server
  [[ $IMAGE_REF =~ ^(.+)@sha256:[0-9a-f]{64}$ && ${BASH_REMATCH[1]} == "$REPOSITORY" ]] \
    || fail "refusing image '$IMAGE_REF': not $REPOSITORY@sha256:<64 hex>. Nothing was registered"
fi

active() {
  aws ecs list-task-definitions --family-prefix "$TEMPLATE" --status ACTIVE --region "$REGION" --output json 2>"$err" \
    | jq -r --arg t "$TEMPLATE" '.taskDefinitionArns[] | select(test(":task-definition/" + $t + ":[0-9]+$"))'
}

# A template update holds two ACTIVE revisions for a few seconds: wait up to a minute for one.
for try in 1 2 3 4 5 6 7; do
  arns=$(active) || fail "could not list $TEMPLATE $(code). Nothing was registered"
  [ -n "$arns" ] && [ "$(wc -l <<<"$arns")" -eq 1 ] && break
  [ "$try" -lt 7 ] || fail "$TEMPLATE does not have exactly one ACTIVE revision. Nothing was registered"
  sleep "$WAIT_SECONDS"
done
template_arn=$arns

template=$(aws ecs describe-task-definition --task-definition "$template_arn" --region "$REGION" \
  --query taskDefinition --output json 2>"$err") || fail "could not describe $template_arn $(code). Nothing was registered"
check() { jq -e "$@" <<<"$template" >/dev/null 2>&1; }
check --arg arn "$template_arn" '.status == "ACTIVE" and .taskDefinitionArn == $arn' \
  || fail "$template_arn must be ACTIVE. Nothing was registered"
check --arg f "$FAMILY" '[.containerDefinitions[].name] == [$f]' \
  || fail "$template_arn must hold one container named $FAMILY. Nothing was registered"
# Only an automated role session other than this deploy's may have registered the template.
check --arg role "$DEPLOY_ROLE" \
  '(.registeredBy // "") as $by | ($by | test("^arn:aws:sts::[0-9]{12}:assumed-role/[^/]+/[^/]+$")) and ($by | split("/")[1]) != $role' \
  || fail "$template_arn was not registered by an automated role session. Nothing was registered"

if [ "$IMAGE_REF" = --check ]; then
  echo "$template_arn can be copied"
  exit 0
fi

copy=$(jq --arg f "$FAMILY" --arg img "$IMAGE_REF" "$AWS_SET | .family = \$f | .containerDefinitions[0].image = \$img" <<<"$template")
new_arn=$(aws ecs register-task-definition --cli-input-json "$copy" --region "$REGION" \
  --query taskDefinition.taskDefinitionArn --output text 2>"$err") \
  || fail "register-task-definition failed $(code); its message is not printed"

# What AWS stored must be the template with only the family and the image changed.
registered=$(aws ecs describe-task-definition --task-definition "$new_arn" --region "$REGION" \
  --query taskDefinition --output json 2>"$err") || fail "could not describe $new_arn $(code). The service was not updated"
# Lists of named entries (environment, secrets, ports) compare by name, not by order.
settings="$AWS_SET | del(.family) | .containerDefinitions |= map(del(.image)) | walk(if type == \"array\" and length > 0 and all(.[]; type == \"object\" and has(\"name\")) then sort_by(.name) else . end)"
jq -e --argjson t "$template" --arg f "$FAMILY" --arg img "$IMAGE_REF" \
  ".family == \$f and [.containerDefinitions[].image] == [\$img] and (($settings) == (\$t | $settings))" \
  <<<"$registered" >/dev/null 2>&1 \
  || fail "$new_arn is not $template_arn with this image. The service was not updated"
now=$(active) || fail "could not list $TEMPLATE again $(code). The service was not updated"
[ "$now" = "$template_arn" ] || fail "$TEMPLATE changed during this run. The service was not updated; re-run"

echo "Registered $new_arn from $template_arn (image $IMAGE_REF)"
echo "arn=$new_arn" >> "$GITHUB_OUTPUT"
