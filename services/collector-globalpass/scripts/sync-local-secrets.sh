#!/usr/bin/env bash
set -euo pipefail

if (($# < 1 || $# > 2)); then
	echo "usage: $0 CREDENTIAL_JSON [TOKEN_DIRECTORY]" >&2
	exit 2
fi

credential_file=$1
token_directory=${2:-"${credential_file%/*}"}
relay_token_file="${token_directory}/globalpass-worker-relay-token"
worker_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)

if [[ ! -f ${credential_file} ]]; then
	echo "credential file does not exist" >&2
	exit 2
fi
# Invalid JSON gets the same message as missing fields.
credential_valid=$(jq -r '
  (.username | type == "string" and length > 0) and
  (.password | type == "string" and length > 0)
' "${credential_file}") || credential_valid=false
if [[ ${credential_valid} != true ]]; then
	echo "credential JSON must contain username and password" >&2
	exit 2
fi

mkdir -p "${token_directory}"
chmod 700 "${token_directory}"
if [[ ! -s ${relay_token_file} ]]; then
	umask 077
	openssl rand -hex 32 >"${relay_token_file}"
fi

cd "${worker_dir}"
jq -jr '.username' "${credential_file}" | bunx wrangler secret put GLOBALPASS_ID
jq -jr '.password' "${credential_file}" | bunx wrangler secret put GLOBALPASS_PASSWORD
tr -d '\r\n' <"${relay_token_file}" | bunx wrangler secret put RELAY_TOKEN

echo "Worker secrets updated without printing secret values"
