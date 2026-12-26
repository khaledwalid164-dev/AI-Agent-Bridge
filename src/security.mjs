const enc = new TextEncoder();

const PEM_KEY_RE = new RegExp(`-----B${'EGIN'} [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\\s\\S]*?(?:-----E${'ND'} [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)`, 'g'); // round15 PGP PRIVATE KEY BLOCK

function isSchemeChar(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}
function isSchemeAlpha(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}
function isWordCode(code) {
  return isSchemeAlpha(code) || (code >= 48 && code <= 57) || code === 95;
}

function redactUrlCredentialsLinear(text) {
  let out = '';
  let pos = 0;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const sep = text.indexOf('://', searchFrom);
    if (sep === -1) break;
    let schemeStart = sep;
    while (schemeStart > pos && isSchemeChar(text.charCodeAt(schemeStart - 1))) schemeStart -= 1;
    if (schemeStart === sep || !isSchemeAlpha(text.charCodeAt(schemeStart))) {
      searchFrom = sep + 3;
      continue;
    }
    if (schemeStart > 0 && isWordCode(text.charCodeAt(schemeStart - 1))) {
      searchFrom = sep + 3;
      continue;
    }
    let i = sep + 3;
    let colonIdx = -1;
    let atIdx = -1;
    while (i < text.length) {
      const ch = text.charCodeAt(i);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11 || ch === 47 || ch === 63 || ch === 35) break;
      if (ch === 64) atIdx = i;
      if (ch === 58 && colonIdx === -1) colonIdx = i;
      i += 1;
    }
    if (atIdx !== -1 && colonIdx !== -1 && atIdx > colonIdx + 1) {
      out += text.slice(pos, colonIdx + 1) + '[REDACTED]@';
      pos = atIdx + 1;
      searchFrom = pos;
    } else {
      searchFrom = sep + 3;
    }
  }
  return pos === 0 ? text : out + text.slice(pos);
}

export function redactSensitiveText(value, secrets = [], maxLength = 500) {
  let text = String(value ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.replaceAll(secret, '[REDACTED]');
  }
  text = text
    .replace(PEM_KEY_RE, '[PRIVATE_KEY_REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._\-+/=]+/gi, '$1 [REDACTED]')
    .replace(/(["']authorization["']\s*:\s*["'])(?!Bearer\b|Basic\b)[^"'\r\n]+(["'])/gi, '$1[REDACTED]$2')
    .replace(/\b(?:xapp|xoxe(?:\.xoxp)?|xox[baprs])-[A-Za-z0-9-]+/g, '[SLACK_TOKEN_REDACTED]') // round9b xoxe config token
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, '[API_KEY_REDACTED]')
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]')
    .replace(/\b(?:xai-|r8_|hf_|pplx-)[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // N149
    .replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, '[API_KEY_REDACTED]') // round7 Stripe
    .replace(/\bwhsec_[A-Za-z0-9]{16,}\b/g, '[API_KEY_REDACTED]') // round7 Stripe webhook
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '[TOKEN_REDACTED]') // round7 GitLab
    .replace(/\bpypi-[A-Za-z0-9_-]{16,}\b/g, '[TOKEN_REDACTED]') // round7 PyPI
    .replace(/\bnpm_[A-Za-z0-9]{16,}\b/g, '[TOKEN_REDACTED]') // round7 npm
    .replace(/\bdo[opr]_v1_[A-Za-z0-9]{16,}\b/g, '[TOKEN_REDACTED]') // round9b DigitalOcean dop/doo/dor // round7
    .replace(/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, '[TOKEN_REDACTED]') // round8 SendGrid
    .replace(/\b(?:shpat|shppa|shpss|shpca)_[A-Za-z0-9]{16,}\b/g, '[TOKEN_REDACTED]') // round8 Shopify
    .replace(/\bsq0(?:atp|csp)-[A-Za-z0-9_-]{16,}\b/g, '[TOKEN_REDACTED]') // round8 Square
    .replace(/\blin_api_[A-Za-z0-9]{16,}\b/g, '[TOKEN_REDACTED]') // round8 Linear
    .replace(/\bre_[A-Za-z0-9]{20,}\b/g, '[TOKEN_REDACTED]') // round8 Resend
    .replace(/\bsbp_[A-Za-z0-9]{20,}\b/g, '[TOKEN_REDACTED]') // round8 Supabase
    .replace(/\bhv[sb]\.[A-Za-z0-9_-]{16,}\b/g, '[TOKEN_REDACTED]') // round8 Vault
    .replace(/\bdp\.(?:st|sa|ct|pt|scim)\.[A-Za-z0-9_-]{16,}\b/g, '[TOKEN_REDACTED]') // round8 Doppler; round15 dp.pt/dp.scim
    .replace(/\bAGE-SECRET-KEY-1[A-Z0-9]{20,}\b/g, '[TOKEN_REDACTED]') // round8 age
    .replace(/\bEAACEdEose0cBA[A-Za-z0-9]{20,}\b/g, '[TOKEN_REDACTED]'); // round8 facebook
  text = redactUrlCredentialsLinear(text) // round7 URL credentials

    .replace(/\bpat_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round8b PAT
    .replace(/\bpat[A-Za-z0-9]{14}\.[0-9a-f]{64}\b/g, '[TOKEN_REDACTED]') // round15 Airtable PAT (pat<id>.<64hex>, no underscore; before hex-secret rule)
    .replace(/\bGOCSPX-[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round8b Google client secret
    .replace(/\bya29\.[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round8b Google OAuth
    .replace(/\bdapi[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round8b Databricks
    .replace(/\bkey-[A-Za-z0-9]{32,}/g, '[API_KEY_REDACTED]') // round8b Mailgun
    .replace(/\bSK[0-9a-f]{32}\b/g, '[API_KEY_REDACTED]') // round8b Twilio
    .replace(/\bEAAC[A-Za-z0-9_-]{20,}/g, '[TOKEN_REDACTED]') // round8b Meta
    .replace(/\bsntrys_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 Sentry
    .replace(/\bglsa_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 Grafana
    .replace(/\bpcsk_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 Pinecone
    .replace(/\btvly-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 Tavily
    .replace(/\bfc-[0-9a-f]{32}\b/g, '[API_KEY_REDACTED]') // round9 Firecrawl
    .replace(/\blsv2_(?:pt|sk)_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 LangSmith
    .replace(/\bHRKU-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 Heroku
    .replace(/\bpscale_(?:tkn|pw)_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 PlanetScale
    .replace(/\bphx_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 PostHog
    .replace(/\brnd_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 Render
    .replace(/\bdckr_pat_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 Docker
    .replace(/\bCFPAT-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 Contentful
    .replace(/\bgldt-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9 GitLab deploy token
    .replace(/\bgl(?:rt|agent|cbt)-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round10 GitLab runner/agent tokens
    .replace(/\bEAA[A-Za-z0-9_-]{20,}/g, '[TOKEN_REDACTED]') // round10 Meta page/user token family
    .replace(/\bnfp_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round10 Netlify PAT
    .replace(/\b1\/\/0[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round10 Google refresh token shape
    .replace(/\bmfa\.[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round10 Discord MFA token
    .replace(/\bsess-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round10 session token shape
    .replace(/\b(connection[_-]?string|dsn)(["']?\s*[=:]\s*["']?)[^\s"']+/gi, '$1$2[REDACTED]') // round9 whole-value connection string
    .replace(/\bphc_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round9b PostHog project key
    .replace(/\bxkeysib-[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round9b Brevo
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[0-9a-f]{32}@/gi, '$1[REDACTED]@') // round9b Sentry-DSN-style key userinfo
    .replace(/\bnfp_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round10 Netlify
    .replace(/\bxaat-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round10 Axiom
    .replace(/\bNR(?:AK|JS)-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round10 New Relic
    .replace(/\brzp_(?:live|test)_[A-Za-z0-9]{14,}/g, '[API_KEY_REDACTED]') // round10 Razorpay
    .replace(/\bFLWSECK(?:_TEST)?-[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round10 Flutterwave
    .replace(/\bAPP_USR-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round10 MercadoPago
    .replace(/\bsb_secret_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round10 Supabase secret key
    .replace(/\bcsk-[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round11b Cerebras
    .replace(/\bfw_[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round11b Fireworks
    .replace(/\bpa-[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round11b Voyage
    .replace(/\bjina_[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round11b Jina
    .replace(/\bapify_api_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round11b Apify
    .replace(/\bsgp_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round11b Sourcegraph
    .replace(/\bCCIPAT_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round11b CircleCI
    .replace(/\bAT(?:ATT|CTT)3xFfG[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round11b Atlassian/Bitbucket
    .replace(/\bddp_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round11b Deno Deploy
    .replace(/\b(?:fm1|fo1)_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round11b Fly.io macaroon
    .replace(/\bops_eyJ[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round11b 1Password service account
    .replace(/\b(?:ak|as)-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round11b Modal token id/secret
    .replace(/\be2b_[A-Za-z0-9_-]{32,}/g, '[API_KEY_REDACTED]') // round11 E2B
    .replace(/\b[ps]k-lf-[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round11 Langfuse
    .replace(/\bsq[ua]_[A-Za-z0-9_-]{32,}/g, '[TOKEN_REDACTED]') // round11 Sonar
    .replace(/\bbkua_[A-Za-z0-9_-]{32,}/g, '[TOKEN_REDACTED]') // round11 Buildkite
    .replace(/\bpolar_oat_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round11 Polar
    .replace(/\bpdl_(?:live|sdbx)_[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round11 Paddle
    .replace(/\b[cc][ks]_[a-f0-9]{32,}/g, '[API_KEY_REDACTED]') // round11 WooCommerce ck_/cs_ hex
    .replace(/\bsecret-(?:test|live)-[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round11 Stytch
    .replace(/\bsk-helicone-[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round11 Helicone
    .replace(/\bglc_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round12 Grafana Cloud
    .replace(/\bamzn\.mws\.[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round12 Amazon MWS
    .replace(/\bamzn1\.(?:application-oa2-client|oa2-cs\.v1)\.[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round12 Login with Amazon
    .replace(/\bsk_[A-Za-z0-9]{16,}/g, '[API_KEY_REDACTED]') // round12 WorkOS/Clerk sk_ secret
    .replace(/\bfigd_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round13w Figma PAT
    .replace(/\bpk_[A-Za-z0-9]{16,}\b/g, '[TOKEN_REDACTED]') // round13w ClickUp/Clerk pk_
    .replace(/\bhcaik_[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round13w Honeycomb
    .replace(/\bpul-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round13w Pulumi
    .replace(/\bglsoat-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round13w GitLab SCIM/OAuth
    .replace(/\bAKCp[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round13w JFrog
    .replace(/\bhvr\.[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round13w Vault recovery
    .replace(/\bBSA[A-Za-z0-9_-]{20,}/g, '[API_KEY_REDACTED]') // round13w Brave Search
    .replace(/\batlasv1\.[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round13w Terraform Cloud
    .replace(/\blin_oauth_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round13w Linear OAuth
    .replace(/\bnrjs-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round13w New Relic browser
    .replace(/\bE21AA[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round14 PayPal access token
    .replace(/\btgp_v1_[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round14 Together
    .replace(/\bcreem_[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round14 Creem
    .replace(/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/g, '[TOKEN_REDACTED]') // round14 Discord bot token shape
    .replace(/\bsb_publishable_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round14d Supabase publishable
    .replace(/\b(?:sk|pk|rk)_(?:proj|car)_[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round14d sk_proj_/Cartesia sk_car_
    .replace(/\b(?:rpa|vck|dtn)_[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]') // round14d RunPod/Vercel/Daytona
    .replace(/\bKGAT_[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round14d Kaggle
    .replace(/\b(?:ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|AROA|ASCA)[0-9A-Z]{16}\b/g, '[AWS_KEY_REDACTED]') // round14d AWS access-key prefixes beyond AKIA/ASIA
    .replace(/\baccess_token\$(?:production|sandbox)\$[A-Za-z0-9_-]{8,}\$[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round14d PayPal/Braintree
    .replace(/\bTEST-\d{8,}-[A-Za-z0-9-]{16,}\b/g, '[TOKEN_REDACTED]') // round14d MercadoPago test token
    .replace(/\bAC[0-9a-f]{32}\b/g, '[TOKEN_REDACTED]') // round14d Twilio account SID shape
    .replace(/\b[0-9a-f]{32}-us\d{1,2}\b/g, '[API_KEY_REDACTED]') // round14d Mailchimp
    .replace(/\bAuthorization\s*:\s*(?!Bearer\b|Basic\b)[^\r\n]+/gi, 'Authorization: [REDACTED]') // round9d/9b Token scheme; round15 whole-line (Digest response=/AWS4 Signature= kin leaked past first token)
    .replace(/\b(Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, '$1: [REDACTED]')
    .replace(/\bgsk_[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]')
    .replace(/\bnvapi-[A-Za-z0-9_-]{16,}/g, '[API_KEY_REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_-]{16,}|ntn_[A-Za-z0-9_-]{16,}|(?:cfut|cfat)_[A-Za-z0-9_-]{16,}|ab_oauth_(?:refresh_)?[A-Za-z0-9_-]{16,})/g, '[TOKEN_REDACTED]')
    .replace(/\bsecret_[A-Za-z0-9_-]{6,}/g, '[TOKEN_REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[AWS_KEY_REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b/g, '[JWT_REDACTED]')
    .replace(/(?<![A-Za-z0-9])(?:Bot\s+|bot)?\d{6,14}:[A-Za-z0-9_-]{20,}\b/g, '[BOT_TOKEN_REDACTED]')
    .replace(/\b[\da-f]{48,}\b/gi, '[HEX_SECRET_REDACTED]') // N149: 40-char SHAs survive
    .replace(/\b((?:[a-z0-9_]+_)?(?:password|passwd|pwd|passphrase|pass[_-]?phrase|secret|client[_-]?secret|shared[_-]?secret|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|credentials?)\s*[=:]\s*)"[^"\r\n]+"/gi, '$1"[REDACTED]"')
    .replace(/\b((?:[a-z0-9_]+_)?(?:password|passwd|pwd|passphrase|pass[_-]?phrase|secret|client[_-]?secret|shared[_-]?secret|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|credentials?)\s*[=:]\s*)'[^'\r\n]+'/gi, "$1'[REDACTED]'")
    .replace(/\b(?:[a-z0-9_]+_)?(password|passwd|pwd|passphrase|pass[_-]?phrase|pin|owner[_-]?pin|otp(?:[_-]?code)?|totp|jwt|bearer|csrf(?:[_-]?token)?|xsrf(?:[_-]?token)?|cookie|private|mfa[_-]?code|verification[_-]?code|recovery[_-]?code|code[_-]?verifier|private[_-]?key|api[_-]?key|secret[_-]?key|access[_-]?key|account[_-]?key|shared[_-]?access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|aws[_-]?secret[_-]?access[_-]?key|client[_-]?secret|shared[_-]?secret|refresh[_-]?token|access[_-]?token|webhook[_-]?secret|signing[_-]?secret|bot[_-]?token|credentials?|secret|token)(["']?\s*[=:]\s*["']?)[^\s,;}"']+/gi, '$1$2[REDACTED]')
    .replace(/([?&]code=)[^&\s"'#]{16,}/gi, '$1[REDACTED]')
    .replace(/\bgloas-[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]') // round15 GitLab OAuth application secret
    // Round15: camelCase credential names (authToken/apiSecret/userPassword)
    // escaped the snake/kebab name table; suffix must end the name, so
    // tokenCount/passwordHint/secretQuestion stay visible.
    .replace(/\b([A-Za-z][A-Za-z0-9]*(?:Token|Secret|Password|Passphrase|Passwd|Pwd|Jwt|Bearer|Csrf|Xsrf|Otp|Cookie|ApiKey|PrivateKey|AccessKey|SigningKey|EncryptionKey|MasterKey|Credential|Credentials)(?:Value|Text|Data)?)(["']?\s*[=:]\s*["']?)[^\s,;}"']+/g, '$1$2[REDACTED]')
    // Round15: SECRET_VALUE/TOKEN_VALUE/API_TOKEN_VALUE kin — credential
    // stem followed by _value/_text/_data escaped the suffix table.
    .replace(/\b((?:[A-Za-z0-9]+[_-])*(?:secret|token|password|passwd|api[_-]?key|private[_-]?key)[_-](?:value|text|data))(["']?\s*[=:]\s*["']?)[^\s,;}"']+/gi, '$1$2[REDACTED]');
  text = text
    .replace(/\bhttps:\/\/hooks\.slack\.com\/services\/[^\s"'<>]+/gi, 'https://hooks.slack.com/services/[REDACTED]') // round9 Slack webhook URL
    .replace(/\bhttps:\/\/(?:discord(?:app)?\.com)\/api\/webhooks\/[^\s"'<>]+/gi, 'https://discord.com/api/webhooks/[REDACTED]') // round9 Discord webhook URL
    .replace(/\b(AccountKey|SharedAccessKey|SharedAccessSignature)(\s*=\s*)[^;\s]+/gi, '$1$2[REDACTED]') // round9 Azure conn string
    .replace(/\b(csrftoken|csrf[_-]?token|xsrf[_-]?token|csrf|xsrf|_csrf)(["']?\s*[=:]\s*["']?)[^\s,;}"']+/gi, '$1$2[REDACTED]') // round9 CSRF token
    .replace(/\b(x-api-key|x-auth-token|api-key)(\s*:\s*)[^\s,;]+/gi, '$1$2[REDACTED]') // round9 header keys
    .replace(/\bsshpass\s+-p\s+\S+/gi, 'sshpass -p [REDACTED]') // round9 sshpass
    .replace(/(\bcurl\b[^\n]*?\s-(?:u|-user)\s+[^:\s]+:)[^\s]+/gi, '$1[REDACTED]'); // round9 curl -u user:pass
  // Round8b: generic credential parameter names, long values only.
  text = text.replace(/\b(sig|signature|auth|key|session(?:[_-]?id)?)(["']?\s*[=:]\s*["']?)[^\s,;}"'&]{12,}/gi, '$1$2[REDACTED]');
  return Number.isFinite(maxLength) ? text.slice(0, maxLength) : text;
}

export function timingSafeEqual(a, b) {
  // Round7/8: empty-vs-empty must never authenticate.
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) return false;
  const left = enc.encode(a);
  const right = enc.encode(b);
  const len = Math.max(left.length, right.length, 64); // N149 fixed floor
  let diff = left.length ^ right.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (left[i % Math.max(1, left.length)] ?? 0) ^ (right[i % Math.max(1, right.length)] ?? 0);
    if (i >= left.length || i >= right.length) diff |= (left.length ^ right.length) & 1;
  }
  return diff === 0;
}

export async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function isTimestampFresh(timestamp, maxSkewSeconds = 300, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof timestamp === 'string') {
    const trimmed = timestamp.trim();
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return false;
    const value = Number(trimmed);
    return Number.isFinite(value) && Math.abs(nowSeconds - value) <= maxSkewSeconds;
  }
  return typeof timestamp === 'number' && Number.isFinite(timestamp) && Math.abs(nowSeconds - timestamp) <= maxSkewSeconds;
}

export async function verifyBridgeHmac({ rawBody, timestamp, signature, secret, nowSeconds }) {
  if (!secret || !timestamp || !signature || !isTimestampFresh(timestamp, 300, nowSeconds)) return false;
  const expected = `sha256=${await hmacSha256Hex(secret, `${timestamp}.${rawBody}`)}`;
  return timingSafeEqual(expected, signature);
}

export function canonicalJsonStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJsonStringify(item))).join(',')}]`;
  const entries = Object.keys(value)
    .sort()
    .filter(key => value[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonicalJsonStringify(value[key])}`);
  return `{${entries.join(',')}}`;
}

const cardSignatureCache = new Map();
const base64url = bytes => { let bin=''; for (let i=0;i<bytes.length;i+=8192) bin += String.fromCharCode(...bytes.subarray(i,i+8192)); return btoa(bin).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_'); }; // N149 no spread overflow

export function canonicalJcs(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('JCS requires finite numbers');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJcs).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => {
      if (value[key] === undefined) throw new TypeError('JCS rejects undefined values');
      return `${JSON.stringify(key)}:${canonicalJcs(value[key])}`;
    }).join(',')}}`;
  }
  throw new TypeError('Unsupported JCS value');
}

export async function signAgentCard(card, privateJwkText, publicJwkText) {
  const privateJwk = JSON.parse(privateJwkText);
  const publicJwk = JSON.parse(publicJwkText);
  if (privateJwk.kty !== 'EC' || privateJwk.crv !== 'P-256' || publicJwk.kty !== 'EC' || publicJwk.crv !== 'P-256') throw new Error('A2A JWK must be P-256');
  const kid = publicJwk.kid ?? privateJwk.kid;
  if (!kid) throw new Error('A2A JWK kid is required');
  const protectedHeader = base64url(enc.encode(JSON.stringify({ alg: 'ES256', kid, typ: 'JOSE' })));
  const payload = base64url(enc.encode(canonicalJcs(card)));
  const cacheKey = `${kid}:${publicJwk.x}:${publicJwk.y}:${payload}`; // N149 rotation-safe
  if (cardSignatureCache.has(cacheKey)) return cardSignatureCache.get(cacheKey);
  const key = await crypto.subtle.importKey('jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${protectedHeader}.${payload}`)));
  if (raw.length !== 64) throw new Error('Expected IEEE P1363 ES256 signature');
  const signature = { protected: protectedHeader, signature: base64url(raw) };
  if (cardSignatureCache.size >= 16) cardSignatureCache.clear();
  cardSignatureCache.set(cacheKey, signature);
  return signature;
}

export async function verifySlackSignature({ rawBody, timestamp, signature, signingSecret, maxSkewSeconds = 300, nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (!signingSecret || typeof rawBody !== 'string' || typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) ||
      Math.abs(nowSeconds - Number(timestamp)) > maxSkewSeconds || typeof signature !== 'string' || !/^v0=[0-9a-f]{64}$/.test(signature)) {
    return false;
  }
  const key = await crypto.subtle.importKey('raw', enc.encode(signingSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const digest = Uint8Array.from(signature.slice(3).match(/../g), hex => Number.parseInt(hex, 16));
  return crypto.subtle.verify('HMAC', key, digest, enc.encode(`v0:${timestamp}:${rawBody}`));
}

function parseNotionTimestampSeconds(timestamp) {
  if (timestamp === undefined || timestamp === null || timestamp === '') return null;
  if (typeof timestamp === 'number') {
    if (!Number.isFinite(timestamp)) return null;
    return timestamp > 1e12 ? Math.floor(timestamp / 1000) : timestamp;
  }
  const str = String(timestamp).trim();
  if (!str) return null;
  const parsed = /^\d+(?:\.\d+)?$/.test(str) ? Number(str) : Date.parse(str) / 1000;
  if (!Number.isFinite(parsed)) return null;
  return parsed > 1e12 ? Math.floor(parsed / 1000) : parsed;
}

export async function verifyNotionSignature({
  rawBody,
  signature,
  secret,
  timestamp,
  maxSkewSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
  requireTimestamp = false,
  replayCache = null,
}) {
  if (!secret || !signature) return false;
  let argTs = null;
  if (timestamp !== undefined && timestamp !== null && timestamp !== '') {
    argTs = parseNotionTimestampSeconds(timestamp);
    if (argTs === null || !isTimestampFresh(argTs, maxSkewSeconds, nowSeconds)) return false;
  } else if (requireTimestamp) {
    return false;
  }
  if (!timingSafeEqual(`sha256=${await hmacSha256Hex(secret, rawBody)}`, signature)) return false;
  let parsedBody = null;
  if (typeof rawBody === 'string') {
    try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = null; }
  }
  if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
    if (parsedBody.timestamp !== undefined && parsedBody.timestamp !== null && parsedBody.timestamp !== '') {
      const bodyTs = parseNotionTimestampSeconds(parsedBody.timestamp);
      if (bodyTs === null || !isTimestampFresh(bodyTs, maxSkewSeconds, nowSeconds)) return false;
      if (argTs !== null && Math.abs(argTs - bodyTs) > 1) return false;
    } else if (argTs === null) {
      return false;
    }
  }
  if (replayCache && typeof replayCache.has === 'function' && typeof replayCache.set === 'function') {
    if (typeof replayCache.entries === 'function' && typeof replayCache.delete === 'function') {
      for (const [k, exp] of replayCache.entries()) {
        if (exp <= nowSeconds) replayCache.delete(k);
      }
    }
    const digest = await crypto.subtle.digest('SHA-256', enc.encode(String(rawBody ?? '')));
    const bodyHash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    const replayKey = parsedBody?.id ? `id:${String(parsedBody.id)}` : `body:${bodyHash}`;
    if (replayCache.has(replayKey)) return false;
    replayCache.set(replayKey, nowSeconds + maxSkewSeconds);
  }
  return true;
}

function parseIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(part => !/^\d+$/.test(part))) return null;
  const values = parts.map(Number);
  return values.every(value => value >= 0 && value <= 255) ? values : null;
}

function isBlockedIpv4([a, b, c = 0]) {
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || a >= 224 ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
}

function parseIpv6(host) {
  const lower = host.toLowerCase();
  const pct = lower.indexOf('%');
  const input = pct === -1 ? lower : lower.slice(0, pct);
  const dotted = input.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  let normalized = input;
  if (dotted) {
    const octets = parseIpv4(dotted[2]);
    if (!octets) return null;
    normalized = `${dotted[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let parts;
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    parts = [...head, ...Array(fill).fill('0'), ...tail];
  } else parts = head;
  if (parts.length !== 8 || parts.some(part => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  return parts.map(part => Number.parseInt(part, 16));
}

function isBlockedIpv6(groups) {
  const zeroPrefix = groups.slice(0, 5).every(group => group === 0);
  if (zeroPrefix && groups[5] === 0 && groups[6] === 0 && groups[7] <= 1) return true;
  const embeddedV4Blocked = (high, low) => isBlockedIpv4([high >> 8, high & 255, low >> 8, low & 255]);
  if (zeroPrefix && groups[5] === 0xffff) return embeddedV4Blocked(groups[6], groups[7]);
  if (zeroPrefix && groups[5] === 0) return embeddedV4Blocked(groups[6], groups[7]);
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) return embeddedV4Blocked(groups[6], groups[7]);
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return true;
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  if (groups[0] === 0x2002 && isBlockedIpv4([groups[1] >> 8, groups[1] & 255, groups[2] >> 8, groups[2] & 255])) return true;
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0) return embeddedV4Blocked(groups[6], groups[7]);
  // ISATAP (RFC 5214): *::5efe:a.b.c.d or *::200:5efe:a.b.c.d embeds IPv4 in the final 32 bits.
  if (groups[5] === 0x5efe && embeddedV4Blocked(groups[6], groups[7])) return true;
  // Reserved 2001::/16 ranges: Teredo (0), PCP Anycast (1::/48), BMWG (2::/48),
  // ORCHID/ORCHIDv2/DRONE/etc (2001:10::/28, 2001:20::/28, 2001:30::/28), and docs (db8).
  // Note: DNS-rebinding defense relies on Cloudflare Workers runtime private-IP egress isolation.
  return (groups[0] & 0xfe00) === 0xfc00 || (groups[0] & 0xffc0) === 0xfe80 ||
    (groups[0] & 0xffc0) === 0xfec0 || (groups[0] & 0xff00) === 0xff00 ||
    (groups[0] === 0x2001 && (groups[1] === 0 || (groups[1] === 1 && groups[2] === 0) || groups[1] === 0x0db8 || (groups[1] === 2 && groups[2] === 0) || (groups[1] >= 0x10 && groups[1] <= 0x3f))) ||
    groups[0] === 0x5f00 ||
    (groups[0] === 0x3fff && (groups[1] & 0xf000) === 0);
}

export function assertPublicUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error('SSRF_BLOCKED: invalid URL'); }
  if (url.protocol !== 'https:') throw new Error('SSRF_BLOCKED: https required');
  if (url.port && url.port !== '443') throw new Error('SSRF_BLOCKED: only port 443 is allowed');
  if (url.username || url.password) throw new Error('SSRF_BLOCKED: credentials in URL are not allowed');
  let host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (!host || (!host.includes('.') && !host.includes(':')) || /\.(svc|corp|home|lan|intranet)$/.test(host) || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.arpa') ||
      /(?:^|\.)(?:nip\.io|sslip\.io|localtest\.me|lvh\.me|xip\.io)$/.test(host)) {
    throw new Error(`SSRF_BLOCKED: private hostname ${host}`);
  }
  const ipv4 = parseIpv4(host);
  if (ipv4 && isBlockedIpv4(ipv4)) throw new Error(`SSRF_BLOCKED: private IPv4 ${host}`);
  if (host.includes(':')) {
    const groups = parseIpv6(host);
    if (!groups || isBlockedIpv6(groups)) throw new Error(`SSRF_BLOCKED: private or invalid IPv6 ${host}`);
  }
  return url.toString();
}

// Track-B round5/6: streaming byte-capped body read. Several surfaces
// previously awaited request.text()/json() fully and only then checked
// length, so an oversized (OAuth: unauthenticated) body was buffered
// whole before rejection. This cancels the stream as soon as the cap
// is exceeded. Non-fatal UTF-8 decode preserves text() semantics.
export async function readBoundedTextBody(source, limit) {
  const tooLarge = () => Object.assign(new Error('Payload too large'), { code: 'PAYLOAD_TOO_LARGE', status: 413 });
  const reader = source?.body?.getReader?.();
  if (!reader) {
    if (typeof source?.text !== 'function') return '';
    const declared = Number(source?.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > limit) throw tooLarge(); // round12 fallback cap precheck
    const text = await source.text();
    if (enc.encode(text).byteLength > limit) throw tooLarge();
    return text;
  }
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let size = 0;
  let body = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.byteLength;
      if (size > limit) throw tooLarge();
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Round7: capped JSON read for upstream (Telegram/Slack/Notion/Linear/
// provider) responses — response.json() buffered the whole body before
// any size check. Streaming cap via readBoundedTextBody; json()-only
// test doubles keep working through the fallback.
export async function readBoundedJsonBody(source, limit = 65_536) {
  if (!source?.body?.getReader && typeof source?.text !== 'function' && typeof source?.json === 'function') {
    // Round15: json()-only fallback had no declared-length precheck
    // (every text() fallback got one in round13w), so an oversized
    // declared body was buffered whole by json() before any check.
    const declared = Number(source?.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > limit) {
      throw Object.assign(new Error('Payload too large'), { code: 'PAYLOAD_TOO_LARGE', status: 413 });
    }
    const parsed = await source.json();
    if (enc.encode(JSON.stringify(parsed) ?? '').byteLength > limit) {
      throw Object.assign(new Error('Payload too large'), { code: 'PAYLOAD_TOO_LARGE', status: 413 });
    }
    return parsed;
  }
  return JSON.parse(await readBoundedTextBody(source, limit));
}

export async function safeFetch(url, init = {}) {
  const signal = init.signal ?? (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(10_000) : undefined);
  return fetch(assertPublicUrl(url), { ...init, ...(signal ? { signal } : {}), redirect: 'manual' });
}
