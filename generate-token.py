import diagnostics as _bolt_diag
_bolt_diag.install_process_hooks()
from pydrive2.auth import GoogleAuth

def generate_creds_with_refresh_token():
    _bolt_diag.trace("BOLT_PY_GENERATE_TOKEN_GENERATE_CREDS_WITH_REFRESH_TOKEN_CALL_01")
    gauth = GoogleAuth()
    gauth.LocalWebserverAuth()
    gauth.SaveCredentialsFile("token.json")  # default filename
    print("✅ Credentials with refresh token saved to token.json")

if __name__ == "__main__":
    generate_creds_with_refresh_token()