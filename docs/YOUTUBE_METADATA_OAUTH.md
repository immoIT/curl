# Private YouTube metadata authorization

This separate browser page at /youtube/metadata uses the official Google Identity Services token model and YouTube Data API v3. It never sends Google access tokens or cookies to the Bolt backend. The only requested authorization scope is youtube.readonly. Access tokens and fetched metadata remain in the page's memory and expire or clear on disconnect/navigation. Disconnect clears the local page session; Google account access can be removed in https://myaccount.google.com/permissions.

## One-time Google Cloud setup

1. Open https://console.cloud.google.com/ using the intended account. Create a dedicated project; do not modify the existing Drive OAuth project.
2. Enable YouTube Data API v3. Set up Google Auth Platform branding, external audience in Testing mode and add only the intended Google account as a test user.
3. Create an OAuth client of type Web application. Under Authorized JavaScript origins add https://tg.bsr-builds.workers.dev (and https://az-curl-v2.bsr-builds.workers.dev only if that deployment is needed). No redirect URI is needed for this popup token flow. Follow Google's authorized-domain requirements if shown.
4. Copy the public OAuth client ID only. Open /youtube/metadata in a regular browser and paste the client ID into the input, or set BOLT_YOUTUBE_OAUTH_CLIENT_ID in the server environment to prefill it. Do not paste or circulate the client secret, password, cookies or access token.
5. Select Connect Google, consent to read-only YouTube access, and enter a video URL. Verify a permitted video returns title, channel and duration. Disconnect after use.

This is not a media download API. It deliberately does not try to bypass YouTube's source access refusal or provide audio/video streams or file-size estimates. Use YouTube Studio for your own video exports and import an authorized copy into Bolt. The existing Drive credentials and server access settings remain unchanged.

Official docs: https://developers.google.com/identity/oauth2/web/guides/use-token-model and https://developers.google.com/youtube/data/reference/rest/v3/videos/list
