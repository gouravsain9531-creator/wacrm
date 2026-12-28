# Enquiry form for a hospital website

For a website that runs PHP (7.4 or newer, with curl), such as WordPress or
plain PHP on Hostinger. The visitor fills in name, mobile and concern, the
lead is saved in the CRM, and then WhatsApp opens with the lead's code.

| File | Where it goes |
| --- | --- |
| `crm-config.php` | **Next to** `public_html`, never inside it. Holds the website key |
| `enquiry.php` | Inside `public_html` |
| `enquiry.js` | Inside `public_html` |
| `enquiry-test.html` | Inside `public_html` for the test, then delete it |

```
your-domain/
├── crm-config.php
└── public_html/
    ├── enquiry.php
    ├── enquiry.js
    └── enquiry-test.html
```

On a subdomain whose folder is inside `public_html`, `enquiry.php` looks for
`crm-config.php` one folder above the subdomain's own folder.

Type the key only into the copy on the website's server. This repository is
public, so the file here must keep its placeholder.

## Test

1. Put a test hospital's key in `crm-config.php`. Every lead is then a TEST lead.
2. Open `/enquiry-test.html?utm_source=ig&utm_medium=paid&utm_campaign=TEST&fbclid=TEST1`.
3. Send the form with a made-up name and number. WhatsApp opens; don't send the message.
4. The lead is in **Hospital dashboard** with source Meta Ad.

## Go live

1. Copy the marked part of `enquiry-test.html` into the real page.
2. Load `<script src="/enquiry.js" defer></script>` on **every** page. It remembers the address the visitor first opened, with its ad marks.
3. Put the real hospital's key in `crm-config.php`.
4. Delete `enquiry-test.html`.

Leave `enquiry.php` out of any page cache. Problems are written to the
website's PHP error log, without patient details.
