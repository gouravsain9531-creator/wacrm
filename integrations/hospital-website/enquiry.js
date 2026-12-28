// Goes inside public_html and on EVERY page of the website:
//   <script src="/enquiry.js" defer></script>
// Remembers the address the visitor arrived on, with its utm_…, fbclid and
// gclid marks, until the browser tab is closed. Holds no key.
(function () {
  var KEY = 'enquiry-landing-page'
  var landing = location.href.split('#')[0]
  try {
    // A new ad click counts as a new arrival.
    var marked = /[?&](utm_source|fbclid|gclid)=/.test(location.search)
    if (marked || !sessionStorage.getItem(KEY)) sessionStorage.setItem(KEY, landing)
    landing = sessionStorage.getItem(KEY)
  } catch {
    // Storage is blocked: this page's own address has to do.
  }

  document.querySelectorAll('form[data-enquiry]').forEach(function (form) {
    form.elements.landing_page.value = landing
    var button = form.querySelector('[type=submit]')
    form.addEventListener('submit', function () {
      button.disabled = true
    })
    // Coming back from WhatsApp shows the old page again.
    window.addEventListener('pageshow', function () {
      button.disabled = false
    })
  })
})()
