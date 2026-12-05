#!/usr/bin/env bash
set -euo pipefail

# Local Apple Silicon macOS signing helper for code-oss builds.
#
# Electron's safeStorage encrypts API keys in the macOS Keychain with an ACL
# tied to the app's code signature identity.
#
# If you sign with ad-hoc ("-"), macOS assigns a new CDHash on every rebuild
# and will re-prompt for Keychain access (or fail to read previously stored keys).
#
# To keep safeStorage Keychain ACLs valid across local rebuilds:
#   1. Open Keychain Access -> Certificate Assistant -> Create a Certificate...
#   2. Name it e.g. "OpenCursor Local Dev", Identity Type: Self Signed Root,
#      Certificate Type: Code Signing.
#   3. Run: LOCAL_CERT_NAME="OpenCursor Local Dev" ./scripts/sign-macos-local.sh /path/to/OpenCursor\ IDE.app

APP_PATH="${1:-}"
LOCAL_CERT_NAME="${LOCAL_CERT_NAME:--}"

if [[ -z "${APP_PATH}" ]]; then
  echo "Usage: LOCAL_CERT_NAME=\"OpenCursor Local Dev\" $0 <path-to-.app>" >&2
  exit 1
fi

if [[ ! -d "${APP_PATH}" ]]; then
  echo "Error: App bundle not found at: ${APP_PATH}" >&2
  exit 1
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: macOS codesign is only supported on Darwin hosts." >&2
  exit 1
fi

if [[ "${LOCAL_CERT_NAME}" == "-" ]]; then
  echo "Note: Signing with ad-hoc identity '-' (LOCAL_CERT_NAME not set)."
  echo "      Electron safeStorage Keychain ACLs will NOT survive rebuilds with ad-hoc signing."
  echo "      Create a persistent self-signed 'Code Signing' cert in Keychain Access and set LOCAL_CERT_NAME."
fi

codesign --force --deep --sign "${LOCAL_CERT_NAME}" "${APP_PATH}"
codesign --verify --deep --strict --verbose=2 "${APP_PATH}"
echo "Successfully signed ${APP_PATH} with identity '${LOCAL_CERT_NAME}'."
