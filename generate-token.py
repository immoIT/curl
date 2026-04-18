from pydrive2.auth import GoogleAuth

def generate_creds_with_refresh_token():
    gauth = GoogleAuth()
    gauth.LocalWebserverAuth()
    gauth.SaveCredentialsFile("token.json")  # default filename
    print("✅ Credentials with refresh token saved to token.json")

if __name__ == "__main__":
    generate_creds_with_refresh_token()