#!/usr/bin/env bash
set -euo pipefail

metadata_file=${1:-/home/risu/.local/state/kogane/smbc-direct-bitwarden-item-id}
encryption_key_file=${2:-/home/risu/.local/state/kogane/smbc-direct-session-encryption-key}

if ! command -v bw >/dev/null; then
	echo "Bitwarden CLI is not available" >&2
	exit 2
fi
if [[ -z ${BW_SESSION:-} ]]; then
	echo "BW_SESSION is required" >&2
	exit 2
fi
if [[ ! -s ${metadata_file} ]]; then
	echo "Bitwarden item-id metadata is required" >&2
	exit 2
fi

item_id=$(tr -d '\r\n' <"${metadata_file}")
if [[ ! ${item_id} =~ ^[0-9a-fA-F-]{36}$ ]]; then
	echo "Bitwarden item-id metadata is invalid" >&2
	exit 2
fi

bw get item "${item_id}" --session "${BW_SESSION}" |
	bun scripts/credential-from-bitwarden.ts |
	bunx wrangler secret put SMBC_CREDENTIAL_JSON

if [[ ! -s ${encryption_key_file} ]]; then
	mkdir -p "$(dirname "${encryption_key_file}")"
	umask 077
	openssl rand -base64 32 >"${encryption_key_file}"
fi
tr -d '\r\n' <"${encryption_key_file}" | bunx wrangler secret put SESSION_ENCRYPTION_KEY
