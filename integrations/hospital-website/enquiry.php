<?php
// Goes inside public_html. Takes the enquiry form, saves it in the CRM and
// opens WhatsApp. The website key is read from ../crm-config.php and never
// reaches the browser.

/** Show a short message and stop. $text is ours, never what the visitor typed. */
function page(int $status, string $title, string $text): void
{
    http_response_code($status);
    header('Content-Type: text/html; charset=utf-8');
    echo '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="robots" content="noindex">'
        . '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' . $title . '</title>'
        . '<body style="font:18px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem">'
        . '<h1 style="font-size:1.5rem">' . $title . '</h1><p>' . $text . '</p>'
        . '<p><a href="javascript:history.back()">Go back</a></p>';
    exit;
}

function field(string $name, int $max): string
{
    $value = $_POST[$name] ?? '';
    $value = is_string($value) ? trim($value) : '';
    return preg_match('/^.{0,' . $max . '}/us', $value, $cut) ? $cut[0] : '';
}

/** @return array{0:int,1:array} HTTP status (0: no answer) and the CRM's answer. */
function send_to_crm(array $config, array $form): array
{
    $call = curl_init(rtrim($config['crm'], '/') . '/api/intake/website');
    curl_setopt_array($call, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => json_encode($form),
        CURLOPT_HTTPHEADER => ['Content-Type: application/json', 'x-intake-key: ' . $config['key']],
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 5,
        CURLOPT_TIMEOUT => 10,
    ]);
    $body = curl_exec($call);
    $status = (int) curl_getinfo($call, CURLINFO_RESPONSE_CODE);
    $answer = is_string($body) ? json_decode($body, true) : null;
    return [$status, is_array($answer) ? $answer : []];
}

header('Cache-Control: no-store');
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    page(405, 'Nothing to show here', 'Please use the enquiry form on our website.');
}
// Forms on other people's websites are refused.
$from = parse_url($_SERVER['HTTP_ORIGIN'] ?? '', PHP_URL_HOST);
if ($from && strcasecmp($from, explode(':', $_SERVER['HTTP_HOST'] ?? '')[0]) !== 0) {
    page(403, 'Not allowed', 'Please use the enquiry form on our website.');
}

$file = dirname($_SERVER['DOCUMENT_ROOT']) . '/crm-config.php';
$config = is_readable($file) ? require $file : null;
if (!is_array($config) || strpos($config['key'] ?? '', 'site_') !== 0) {
    error_log('enquiry.php: crm-config.php is missing or has no website key');
    page(500, 'Sorry, the form is not working', 'Please call the hospital instead.');
}

$form = [
    'name' => field('name', 200),
    'mobile' => field('mobile', 30),
    'concern' => field('concern', 500),
    'company' => field('company', 200),
    // Filled in by enquiry.js; without it, the page the form was on.
    'landing_page' => field('landing_page', 4000)
        ?: (($_SERVER['HTTP_REFERER'] ?? '') ?: 'https://' . ($_SERVER['HTTP_HOST'] ?? '') . '/'),
    'user_agent' => $_SERVER['HTTP_USER_AGENT'] ?? '',
];
if ($form['name'] === '' || $form['mobile'] === '' || $form['concern'] === '') {
    page(400, 'Something is missing', 'Please fill in your name, mobile number and concern.');
}

[$status, $answer] = send_to_crm($config, $form);
if ($status === 0 || $status >= 500) {
    // Safe to repeat: the CRM keeps one lead per mobile number.
    [$status, $answer] = send_to_crm($config, $form);
}

if ($status === 200) {
    $whatsapp = $answer['whatsapp_url'] ?? '';
    if (is_string($whatsapp) && strpos($whatsapp, 'https://wa.me/') === 0) {
        header('Location: ' . $whatsapp, true, 303);
        exit;
    }
    page(200, 'Thank you', 'We have received your enquiry. The hospital will call you.');
}
if ($status === 400) {
    page(400, 'Please check the form', 'Enter your name and a correct mobile number.');
}
if ($status === 429) {
    page(429, 'We already have your enquiry', 'The hospital will call you. Please call us if it is urgent.');
}
error_log('enquiry.php: the CRM answered ' . $status); // No patient details in the log.
page(502, 'Sorry, that did not work', 'Your enquiry was not saved. Please try again in a minute, or call the hospital.');
