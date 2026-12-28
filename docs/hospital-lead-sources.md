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

Ready-made files for a PHP or WordPress website, with the steps:
[`integrations/hospital-website`](../integrations/hospital-website/README.md).

Source by link: `gclid` or `utm_source=google|gbp` is Google; Facebook or
Instagram with a paid `utm_medium` is Meta Ad; Instagram without one is
Instagram; everything else is Website. Use
`utm_source=gbp` on the Google profile and `utm_source=ig&utm_medium=social`
in the Instagram bio.

## Meta lead forms

Point the Page webhook (field `leadgen`) to `/api/meta/leadgen` and use the
verify token from Setup. The Page token needs `leads_retrieval`,
`pages_show_list`, `pages_read_engagement`, `pages_manage_metadata` and
`ads_management`. The signature is checked with `META_APP_SECRET`.

## Outcomes to Meta

- **Matched by:** lead ID (forms), `ctwa_clid` (WhatsApp ads), `fbclid` with a hashed phone (website). Without one the lead is "internal only".
- **Never sent:** problem, department, place, name, page path, raw phone.
- **Test mode** sends TEST leads only, with the test event code. **Live** sends real leads only and opens after Meta has accepted a test event. Meta counts test events too.
- **WhatsApp names:** Lead received goes as `LeadSubmitted`, Qualified as `QualifiedLead`. Meta's documentation does not list the other names for WhatsApp events; a refusal shows up as failed.
- **Retry:** 8 tries over about two days, then "failed" with the reason. A WhatsApp event that Meta never answered is not repeated, because Meta does not remove doubles there.
- **Too late:** Meta refuses events older than 7 days.

Events go out right after each change. For retries at quiet hours, call
`GET /api/meta/cron` every 5 minutes with the header `x-cron-secret` set to
`AUTOMATION_CRON_SECRET`.
