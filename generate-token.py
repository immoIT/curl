from pydrive2.auth import GoogleAuth
from py.diagnostics import traced, logger

@traced
def generate_creds_with_refresh_token():
    logger.info("oauth_start")
    gauth = GoogleAuth()
    gauth.LocalWebserverAuth()
    gauth.SaveCredentialsFile("token.json")  # default filename
    logger.info("oauth_credentials_saved")

if __name__ == "__main__":
    generate_creds_with_refresh_token()