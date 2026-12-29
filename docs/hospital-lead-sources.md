# Hospital leads: sources and Meta outcomes

Every lead keeps the source and IDs it was created with. Outcomes of leads
that carry a Meta ID go back to Meta, each once per lead. All settings are on
**Hospital dashboard → Setup** (owner only).

## Website form

The website's **server** posts the form. The key must never be in the page
itself: anyone could read it there. Browsers are refused on purpose (no CORS).

```
POST /api/intake/website
x-intake-key: <key from Setup>
Content-Type: application/json
```

| Field | Needed | Meaning |
| --- | --- | --- |
| `name`, `mobile` | yes | Mobile with or without country code |
| `landing_page` | yes | Full address the visitor first opened, with its `?utm_…&fbclid=…&gclid=…` part |
| `user_agent` | yes, for Meta | The visitor's browser, from the request the website received |
| `concern`, `department`, `city` | no | In the patient's own words; never sent to Meta |
| `company` | no | Hidden field. Anything in it means a robot, and nothing is saved |

The answer is `{ "saved": true, "reference": "SRK-…", "whatsapp_url": "https://wa.me/…" }`.
Send the visitor to `whatsapp_url`: the code in the text joins the chat to the
same lead. Limits: 60 forms a minute per hospital, 5 an hour per mobile.

```php
$answer = json_decode(file_get_contents('https://YOUR-CRM/api/intake/website', false,
  stream_context_create(['http' => ['method' => 'POST', 'ignore_errors' => true,
    'header' => "Content-Type: application/json\r\nx-intake-key: " . getenv('CRM_INTAKE_KEY'),
    'content' => json_encode([
      'name' => $_POST['name'], 'mobile' => $_POST['mobile'], 'concern' => $_POST['concern'],
      'company' => $_POST['company'], 'landing_page' => $_POST['landing_page'],
      'user_agent' => $_SERVER['HTTP_USER_AGENT'],
    ])]])), true);
if (!empty($answer['whatsapp_url'])) header('Location: ' . $answer['whatsapp_url']);
```

## Source of a lead

Instagram, Facebook, Meta Ad, Website, GBP (Google Business Profile), Google
Ads, WhatsApp, Walk-in, Referral, Call, Other. The website form reads it from
the link, first match wins:

| Marks on the link | Source |
| --- | --- |
| any `gclid`; `utm_source=google` with a paid `utm_medium` | Google Ads |
| `utm_source=gbp`, `gmb`, `google-business`, `google-maps` | GBP |
| `utm_source=ig`, `instagram`, `fb`, `facebook`, `meta` with a paid `utm_medium` | Meta Ad |
| `utm_source=ig`, `instagram` | Instagram |
| `utm_source=fb`, `facebook` | Facebook |
| anything else, or nothing | Website |

Paid is `cpc`, `ppc`, `paid`, `paid_social`, `paid_search` or `ads`.

**Links to share** in Setup makes the links for the Instagram bio, the Facebook
Page, the Google profile (website and appointment) and the website, once the
page with the form is saved. Buttons inside the website stay plain: a marked
one would replace the source the visitor arrived with. Each place also has a
direct WhatsApp link, whose code is in the message text; without that text the
lead is saved as WhatsApp.

Owner, admin, caller and reception can correct a source. The activity log keeps
who, when, the old and the new one. Click IDs and link marks never change, and
neither does what Meta is told. Reception must choose a source for a walk-in.

Leads from before this list may show **Google (old)** or **Reception (old)**.
They are not renamed, because nothing says which of the new names is right.

## Meta lead forms

Once per Meta app: point the Page webhook (field `leadgen`) to
`/api/meta/leadgen` and use the verify token from Setup. The signature is
checked with `META_APP_SECRET`.

Per hospital: **Connect Facebook Page** in Setup. The owner signs in at Meta and
picks the Page. The app is then subscribed to its new leads and the Page's
token is saved encrypted. It needs:

- `META_APP_ID` and `META_APP_SECRET` on the server.
- `https://YOUR-CRM/api/meta/page-login/callback` under the app's **Valid OAuth
  Redirect URIs**. The address comes from `NEXT_PUBLIC_SITE_URL` if that is set.
- The permissions `leads_retrieval`, `pages_manage_metadata`, `pages_show_list`
  and `pages_read_engagement`. With Facebook Login for Business they belong in
  a login configuration, whose ID goes in `META_LOGIN_CONFIG_ID`.

A Page token can also be entered by hand. The campaign name on a lead needs
`ads_management` too; without it only the ad's ID is saved.

## Outcomes to Meta

- **Matched by:** lead ID (forms), `ctwa_clid` (WhatsApp ads), `fbclid` with a hashed phone (website). Without one the lead is "internal only".
- **Never sent:** problem, department, place, name, page path, raw phone.
- **Test mode** sends TEST leads only, with the test event code. **Live** sends real leads only and opens after Meta has accepted a test event. Meta counts test events too.
- **WhatsApp ads:** only two outcomes go to Meta: Lead received as `LeadSubmitted` and Qualified as `QualifiedLead`. Meta's list for messaging has no name for the others, so they stay in the CRM as "not sent" (migration 084).
- **Retry:** 8 tries over about two days, then "failed" with the reason. A WhatsApp event that Meta never answered is not repeated, because Meta does not remove doubles there.
- **Too late:** Meta refuses events older than 7 days.

Events go out right after each change. For retries at quiet hours, call
`GET /api/meta/cron` every 5 minutes with the header `x-cron-secret` set to
`AUTOMATION_CRON_SECRET`.
