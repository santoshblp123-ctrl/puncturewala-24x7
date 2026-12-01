<?php
/**
 * PunctureWala 24x7 — Universal Real-Time PHP Backend
 * Connects Customer App ↔ Admin Panel seamlessly on Hostinger, Apache, LiteSpeed, Nginx.
 */

// Enable CORS
header("Access-Control-Allow-Origin: *");
header("Access-Control-Allow-Methods: GET, POST, OPTIONS");
header("Access-Control-Allow-Headers: Content-Type, Authorization, X-Admin-Token, X-Requested-With");

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(204);
    exit;
}

$pwRootDir = (basename(__DIR__) === 'api' ? dirname(__DIR__) : __DIR__);
$dataDir = $pwRootDir . '/data';
if (!is_dir($dataDir)) {
    @mkdir($dataDir, 0777, true);
}

$pwExternalDlBackup = '';
$pwParentDir = dirname($pwRootDir);
if ($pwParentDir && $pwParentDir !== DIRECTORY_SEPARATOR && @is_dir($pwParentDir) && @is_writable($pwParentDir)) {
    $pwExternalDlBackup = $pwParentDir . '/.pw_apk_downloads_backup.json';
}

$ordersFile = $dataDir . '/orders.json';
$stateFile  = $dataDir . '/state.json';
$usersFile  = $dataDir . '/users.json';
$mechanicsFile = $dataDir . '/mechanics.json';

// Initialize default mechanics if not exists
if (!file_exists($mechanicsFile)) {
    $defaultMechanics = [
        ['id' => 'M-1', 'name' => 'संतोष मिस्त्री', 'role' => 'वरिष्ठ टेक्नीशियन', 'phone' => '9876543210', 'vehicle' => 'HP64-BT-9821', 'ordersToday' => 12, 'rating' => '4.9', 'status' => 'free'],
        ['id' => 'M-2', 'name' => 'सुरेश कुमार', 'role' => 'टेक्नीशियन', 'phone' => '9876543211', 'vehicle' => 'DL3C-AE-7740', 'ordersToday' => 9, 'rating' => '4.7', 'status' => 'busy']
    ];
    file_put_contents($mechanicsFile, json_encode($defaultMechanics, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE));
}

// Initialize default orders if not exists (starts fresh with 0 orders)
if (!file_exists($ordersFile)) {
    $defaultOrders = [];
    file_put_contents($ordersFile, json_encode($defaultOrders, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE));
}

// Initialize default users if not exists
if (!file_exists($usersFile)) {
    file_put_contents($usersFile, json_encode([], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE));
}

function getDefaultRates() {
    return [
        'baseVisit' => 150,
        'freeKm' => 2,
        'perKm' => 15,
        'vipCharge' => 150,
        'nightCharge' => 100,
        'bikePuncture' => 60,
        'carPuncture' => 100,
        'tubePuncture' => 120,
        'stepneyChange' => 150,
        'airRefill' => 50
    ];
}

// Initialize default state if not exists
if (!file_exists($stateFile)) {
    $defaultState = [
        'vanStatus' => ['free' => true, 'busyMinutes' => 0, 'appOnline' => true, 'offlineReason' => ''],
        'mechanicContact' => [
            'name' => 'SANTOSH (ऑन-ड्यूटी)',
            'phone' => '9876543210',
            'tagline' => 'सीधे कॉल करें • 10-15 मिनट में ऑन-साइट पहुँचेगा'
        ],
        'shopLocation' => [
            'name' => 'संतोष टायर & पंचर वर्क्स (मेन वर्कशॉप)',
            'address' => 'NH-205 हाईवे, बिलासपुर (HP)',
            'landmark' => '31°19\'48.8"N 76°52\'23.9"E',
            'phone' => '9876543210',
            'timings' => '24×7 खुला है (Always Open)',
            'lat' => 31.3302174,
            'lng' => 76.8732986,
            'distanceKm' => 2.1
        ],
        'rates' => getDefaultRates(),
        'mechanicLocs' => [],
        'orderCounter' => 1042,
        'apkDownloads' => ['count' => 0, 'lastDownloadAt' => null]
    ];
    file_put_contents($stateFile, json_encode($defaultState, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE));
}

function safeReadJson($filePath, $default = []) {
    if (!file_exists($filePath)) return $default;
    $fp = @fopen($filePath, 'rb');
    if (!$fp) return $default;
    @flock($fp, LOCK_SH);
    $data = @stream_get_contents($fp);
    @flock($fp, LOCK_UN);
    @fclose($fp);
    if (empty($data)) return $default;
    $decoded = json_decode($data, true);
    return is_array($decoded) ? $decoded : $default;
}

function safeWriteJson($filePath, $data) {
    $dir = dirname($filePath);
    if (!is_dir($dir)) {
        @mkdir($dir, 0755, true);
    }
    $fp = @fopen($filePath, 'c+b');
    if (!$fp) {
        return @file_put_contents($filePath, json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE), LOCK_EX) !== false;
    }
    @flock($fp, LOCK_EX);
    @ftruncate($fp, 0);
    @fwrite($fp, json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE));
    @fflush($fp);
    @flock($fp, LOCK_UN);
    @fclose($fp);
    return true;
}

function getOrders() {
    global $ordersFile;
    return safeReadJson($ordersFile, []);
}

function saveOrders($orders) {
    global $ordersFile;
    return safeWriteJson($ordersFile, $orders);
}

function normalizeUserEmail($email) {
    return strtolower(trim((string)$email));
}

function normalizeUserPhoneKey($phone) {
    $digits = preg_replace('/\D+/', '', (string)$phone);
    if (strlen($digits) >= 10) {
        return substr($digits, -10);
    }
    return '';
}

function formatCanonicalUserPhone($phone) {
    $key = normalizeUserPhoneKey($phone);
    return $key !== '' ? ('+91 ' . $key) : trim((string)$phone);
}

function getNextUserId($users) {
    $maxNum = 1000;
    if (is_array($users)) {
        foreach ($users as $u) {
            if (preg_match('/^USR-(\d+)$/i', trim((string)($u['id'] ?? '')), $m)) {
                $n = (int)$m[1];
                if ($n > $maxNum) $maxNum = $n;
            }
        }
    }
    return 'USR-' . ($maxNum + 1);
}

function findUserIndexByIdentity($users, $email = '', $phoneKey = '', $uid = '', $id = '', $excludeId = '') {
    if (!is_array($users)) return -1;
    if ($email !== '') {
        foreach ($users as $idx => $u) {
            if ($excludeId !== '' && ($u['id'] ?? '') === $excludeId) continue;
            if (normalizeUserEmail($u['email'] ?? '') === $email) return $idx;
        }
    }
    if ($phoneKey !== '') {
        foreach ($users as $idx => $u) {
            if ($excludeId !== '' && ($u['id'] ?? '') === $excludeId) continue;
            if (normalizeUserPhoneKey($u['phone'] ?? '') === $phoneKey) return $idx;
        }
    }
    if ($uid !== '') {
        foreach ($users as $idx => $u) {
            if ($excludeId !== '' && ($u['id'] ?? '') === $excludeId) continue;
            if (trim((string)($u['uid'] ?? '')) === $uid) return $idx;
        }
    }
    if ($id !== '') {
        foreach ($users as $idx => $u) {
            if ($excludeId !== '' && ($u['id'] ?? '') === $excludeId) continue;
            if (trim((string)($u['id'] ?? '')) === $id) return $idx;
        }
    }
    return -1;
}

function deduplicateUsersList($rawList) {
    if (!is_array($rawList)) return ['list' => [], 'changed' => false];
    $changed = false;
    $merged = [];
    for ($i = count($rawList) - 1; $i >= 0; $i--) {
        $item = $rawList[$i];
        if (!is_array($item)) {
            $changed = true;
            continue;
        }
        $email = normalizeUserEmail($item['email'] ?? '');
        $phoneKey = normalizeUserPhoneKey($item['phone'] ?? '');
        $uid = trim((string)($item['uid'] ?? ''));
        $canonPhone = $phoneKey !== '' ? ('+91 ' . $phoneKey) : trim((string)($item['phone'] ?? ''));
        $existingIdx = findUserIndexByIdentity($merged, $email, $phoneKey, $uid);
        if ($existingIdx !== -1) {
            $aFirst = (int)($merged[$existingIdx]['firstLogin'] ?? 0);
            $bFirst = (int)($item['firstLogin'] ?? 0);
            if ($bFirst > 0 && ($aFirst === 0 || $bFirst < $aFirst)) {
                $merged[$existingIdx]['firstLogin'] = $bFirst;
            }
            $aLast = (int)($merged[$existingIdx]['lastLogin'] ?? 0);
            $bLast = (int)($item['lastLogin'] ?? 0);
            $merged[$existingIdx]['lastLogin'] = max($aLast, $bLast) ?: $aLast;
            $merged[$existingIdx]['loginCount'] = ((int)($merged[$existingIdx]['loginCount'] ?? 1)) + ((int)($item['loginCount'] ?? 1));
            $merged[$existingIdx]['totalOrders'] = ((int)($merged[$existingIdx]['totalOrders'] ?? 0)) + ((int)($item['totalOrders'] ?? 0));
            $itemName = trim((string)($item['name'] ?? ''));
            $exName = trim((string)($merged[$existingIdx]['name'] ?? ''));
            if (($exName === '' || $exName === 'ग्राहक') && $itemName !== '' && $itemName !== 'ग्राहक') {
                $merged[$existingIdx]['name'] = $itemName;
            }
            if (empty($merged[$existingIdx]['email']) && $email !== '') $merged[$existingIdx]['email'] = $email;
            if (empty($merged[$existingIdx]['phone']) && $canonPhone !== '') $merged[$existingIdx]['phone'] = $canonPhone;
            if (empty($merged[$existingIdx]['photoURL']) && !empty($item['photoURL'])) {
                $merged[$existingIdx]['photoURL'] = trim((string)$item['photoURL']);
            }
            if (empty($merged[$existingIdx]['defaultVehicle']) && !empty($item['defaultVehicle'])) {
                $merged[$existingIdx]['defaultVehicle'] = trim((string)$item['defaultVehicle']);
            }
            $changed = true;
            continue;
        }
        $copy = $item;
        if ($email !== '' && ($copy['email'] ?? '') !== $email) { $copy['email'] = $email; $changed = true; }
        if ($canonPhone !== '' && ($copy['phone'] ?? '') !== $canonPhone) { $copy['phone'] = $canonPhone; $changed = true; }
        array_unshift($merged, $copy);
    }
    $seenIds = [];
    for ($i = count($merged) - 1; $i >= 0; $i--) {
        $cid = trim((string)($merged[$i]['id'] ?? ''));
        if ($cid === '' || isset($seenIds[$cid])) {
            $merged[$i]['id'] = getNextUserId($merged);
            $changed = true;
        }
        $seenIds[$merged[$i]['id']] = true;
    }
    return ['list' => $merged, 'changed' => $changed];
}

function getUsers() {
    global $usersFile;
    $raw = safeReadJson($usersFile, []);
    $deduped = deduplicateUsersList($raw);
    if ($deduped['changed']) {
        safeWriteJson($usersFile, $deduped['list']);
    }
    return $deduped['list'];
}

function saveUsers($users) {
    global $usersFile;
    return safeWriteJson($usersFile, $users);
}

function getMechanics() {
    global $mechanicsFile;
    $default = [
        ['id' => 'M-1', 'name' => 'संतोष मिस्त्री', 'role' => 'वरिष्ठ तकनीशियन', 'phone' => '9876543210', 'vehicle' => 'HP64-BT-9821', 'ordersToday' => 12, 'rating' => '4.9', 'status' => 'free'],
        ['id' => 'M-2', 'name' => 'सुरेश कुमार', 'role' => 'तकनीशियन', 'phone' => '9876543211', 'vehicle' => 'DL3C-AE-7740', 'ordersToday' => 9, 'rating' => '4.7', 'status' => 'busy']
    ];
    return safeReadJson($mechanicsFile, $default);
}

function saveMechanics($mechanics) {
    global $mechanicsFile;
    return safeWriteJson($mechanicsFile, $mechanics);
}

function getState() {
    global $stateFile;
    return safeReadJson($stateFile, []);
}

function saveState($state) {
    global $stateFile;
    return safeWriteJson($stateFile, $state);
}

function getRequestBody() {
    $raw = file_get_contents('php://input');
    return json_decode($raw, true) ?: [];
}

define('PW_INITIAL_ADMIN_SALT', 'c2032e07318cb806c74e95a2a0f063b2');
define('PW_INITIAL_ADMIN_HASH', '359fb7ea55d9e76997d1a6131d4ce8b37fcf4b04eaa89a3e58f68949e018b0f1');

function pwBase64UrlEncode($data) {
    return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
}

function pwBase64UrlDecode($str) {
    $pad = strlen($str) % 4;
    if ($pad) $str .= str_repeat('=', 4 - $pad);
    return base64_decode(strtr($str, '-_', '+/'));
}

function pwRandomHex($bytes = 16) {
    if (function_exists('random_bytes')) {
        return bin2hex(random_bytes($bytes));
    }
    return bin2hex(openssl_random_pseudo_bytes($bytes));
}

function pwHashAdminPassword($password, $salt) {
    return hash_pbkdf2('sha256', (string)$password, (string)$salt, 100000, 64, false);
}

function pwEnsureAdminAuth(&$state) {
    $dirty = false;
    if (!isset($state['adminAuth']) || !is_array($state['adminAuth'])) {
        $state['adminAuth'] = [];
        $dirty = true;
    }
    if (empty($state['adminAuth']['salt']) || empty($state['adminAuth']['passwordHash'])) {
        $state['adminAuth']['salt'] = PW_INITIAL_ADMIN_SALT;
        $state['adminAuth']['passwordHash'] = PW_INITIAL_ADMIN_HASH;
        $state['adminAuth']['passwordChangedAt'] = (int)(time() * 1000);
        $dirty = true;
    }
    if (empty($state['adminAuth']['tokenSecret'])) {
        $state['adminAuth']['tokenSecret'] = pwRandomHex(32);
        $dirty = true;
    }
    if ($dirty) {
        saveState($state);
    }
    return $state['adminAuth'];
}

function pwVerifyAdminPassword($password) {
    $state = getState();
    $auth = pwEnsureAdminAuth($state);
    $candidate = pwHashAdminPassword($password, $auth['salt']);
    return hash_equals(strtolower((string)$auth['passwordHash']), strtolower($candidate));
}

function pwIssueAdminToken($remember = false) {
    $state = getState();
    $auth = pwEnsureAdminAuth($state);
    $now = time() * 1000;
    $ttlMs = $remember ? (30 * 24 * 60 * 60 * 1000) : (12 * 60 * 60 * 1000);
    $payload = [
        'role' => 'admin',
        'iat' => $now,
        'exp' => $now + $ttlMs,
        'ver' => (int)($auth['passwordChangedAt'] ?? 0)
    ];
    $payloadB64 = pwBase64UrlEncode(json_encode($payload, JSON_UNESCAPED_SLASHES));
    $sig = pwBase64UrlEncode(hash_hmac('sha256', $payloadB64, $auth['tokenSecret'], true));
    return ['token' => $payloadB64 . '.' . $sig, 'expiresAt' => $payload['exp']];
}

function pwExtractAdminToken() {
    if (!empty($_SERVER['HTTP_X_ADMIN_TOKEN'])) {
        return trim((string)$_SERVER['HTTP_X_ADMIN_TOKEN']);
    }
    $authHeader = $_SERVER['HTTP_AUTHORIZATION'] ?? '';
    if (!empty($authHeader) && preg_match('/^Bearer\s+(.+)$/i', $authHeader, $m)) {
        return trim($m[1]);
    }
    if (!empty($_GET['adminToken'])) {
        return trim((string)$_GET['adminToken']);
    }
    return '';
}

function pwIsValidAdminToken($token) {
    if (empty($token) || strpos($token, '.') === false) return false;
    $parts = explode('.', $token, 2);
    if (count($parts) !== 2 || empty($parts[0]) || empty($parts[1])) return false;
    $state = getState();
    $auth = pwEnsureAdminAuth($state);
    $expectedSig = pwBase64UrlEncode(hash_hmac('sha256', $parts[0], $auth['tokenSecret'], true));
    if (!hash_equals($expectedSig, $parts[1])) return false;
    $payload = json_decode(pwBase64UrlDecode($parts[0]), true);
    if (!is_array($payload) || ($payload['role'] ?? '') !== 'admin') return false;
    if (empty($payload['exp']) || (time() * 1000) > (int)$payload['exp']) return false;
    if ((int)($payload['ver'] ?? 0) !== (int)($auth['passwordChangedAt'] ?? 0)) return false;
    return true;
}

function pwRequireAdminAuth() {
    if (!pwIsValidAdminToken(pwExtractAdminToken())) {
        jsonResponse([
            'success' => false,
            'authRequired' => true,
            'error' => 'एडमिन पैनल पासवर्ड सत्यापन आवश्यक है (Unauthorized)'
        ], 401);
    }
}

function jsonResponse($data, $code = 200) {
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
    header('Pragma: no-cache');
    echo json_encode($data, JSON_UNESCAPED_UNICODE);
    exit;
}

// Parse Route
$route = $_GET['route'] ?? '';
$route = trim($route, '/');
if (empty($route)) {
    $uri = $_SERVER['REQUEST_URI'] ?? '';
    $path = parse_url($uri, PHP_URL_PATH);
    $path = preg_replace('#^/api/?#', '', $path);
    $route = trim($path, '/');
}

$method = $_SERVER['REQUEST_METHOD'];

// ── GET /api/admin-verify (or admin-auth/verify) ────────
if (($route === 'admin-verify' || $route === 'admin-auth/verify') && $method === 'GET') {
    $state = getState();
    pwEnsureAdminAuth($state);
    $ok = pwIsValidAdminToken(pwExtractAdminToken());
    jsonResponse(['success' => true, 'authenticated' => $ok, 'configured' => true]);
}

// ── POST /api/admin-login (or admin-auth/login) ─────────
if (($route === 'admin-login' || $route === 'admin-auth/login') && $method === 'POST') {
    $body = getRequestBody();
    $password = (string)($body['password'] ?? '');
    $remember = !empty($body['remember']);
    if ($password === '') {
        jsonResponse(['success' => false, 'authenticated' => false, 'error' => '⚠️ कृपया एडमिन पासवर्ड दर्ज करें!'], 400);
    }
    if (!pwVerifyAdminPassword($password)) {
        jsonResponse(['success' => false, 'authenticated' => false, 'error' => '⚠️ गलत पासवर्ड! कृपया सही एडमिन पासवर्ड दर्ज करें।'], 401);
    }
    $issued = pwIssueAdminToken($remember);
    jsonResponse(['success' => true, 'authenticated' => true, 'token' => $issued['token'], 'expiresAt' => $issued['expiresAt']]);
}

// ── POST /api/admin-change-password ─────────────────────
if (($route === 'admin-change-password' || $route === 'admin-auth/change-password') && $method === 'POST') {
    pwRequireAdminAuth();
    $body = getRequestBody();
    $currentPassword = (string)($body['currentPassword'] ?? '');
    $newPassword = trim((string)($body['newPassword'] ?? ''));
    if (!pwVerifyAdminPassword($currentPassword)) {
        jsonResponse(['success' => false, 'error' => '⚠️ वर्तमान (पुराना) पासवर्ड गलत है!'], 401);
    }
    if (strlen($newPassword) < 4) {
        jsonResponse(['success' => false, 'error' => '⚠️ नया पासवर्ड कम से कम 4 अक्षर/अंक का होना चाहिए!'], 400);
    }
    $state = getState();
    pwEnsureAdminAuth($state);
    $state['adminAuth']['salt'] = pwRandomHex(16);
    $state['adminAuth']['passwordHash'] = pwHashAdminPassword($newPassword, $state['adminAuth']['salt']);
    $state['adminAuth']['passwordChangedAt'] = (int)(time() * 1000);
    saveState($state);
    $issued = pwIssueAdminToken(true);
    jsonResponse([
        'success' => true,
        'token' => $issued['token'],
        'expiresAt' => $issued['expiresAt'],
        'message' => '✅ एडमिन पासवर्ड सफलतापूर्वक बदल दिया गया!'
    ]);
}

// ── GET /api/orders ──────────────────────────────────────
if ($route === 'orders' && $method === 'GET') {
    jsonResponse(getOrders());
}

function sanitizeExtraItems($raw) {
    if (!is_array($raw)) return [];
    $out = [];
    foreach ($raw as $item) {
        if (!is_array($item)) continue;
        $name = mb_substr(trim((string)($item['name'] ?? '')), 0, 80, 'UTF-8');
        if ($name === '') continue;
        $qty = isset($item['qty']) ? (int)$item['qty'] : 1;
        if ($qty < 1) $qty = 1;
        if ($qty > 99) $qty = 99;
        $price = isset($item['price']) && is_numeric($item['price']) ? (int)round((float)$item['price']) : 0;
        if ($price < 0) $price = 0;
        if ($price > 100000) $price = 100000;
        $id = substr(trim((string)($item['id'] ?? ('item-' . (count($out) + 1)))), 0, 48);
        $out[] = ['id' => $id, 'name' => $name, 'qty' => $qty, 'price' => $price];
        if (count($out) >= 30) break;
    }
    return $out;
}

function calcItemsTotal($items) {
    $sum = 0;
    foreach ($items as $it) {
        $sum += ((int)($it['price'] ?? 0)) * ((int)($it['qty'] ?? 1));
    }
    return $sum;
}

// ── POST /api/book ───────────────────────────────────────
if ($route === 'book' && $method === 'POST') {
    $body = getRequestBody();
    $state = getState();
    $vs = $state['vanStatus'] ?? [];
    if (isset($vs['appOnline']) && $vs['appOnline'] === false) {
        $reason = !empty($vs['offlineReason']) ? $vs['offlineReason'] : 'ऐप अभी एडमिन द्वारा ऑफलाइन (बंद) की गई है।';
        jsonResponse(['success' => false, 'offline' => true, 'error' => $reason], 503);
    }

    $orders = getOrders();
    $reqClientId = trim((string)($body['clientRequestId'] ?? ''));
    $reqPhoneClean = substr(preg_replace('/\D+/', '', (string)($body['phone'] ?? '')), -10);
    $reqVehClean = preg_replace('/[^A-Z0-9]+/', '', strtoupper((string)($body['vehicleNumber'] ?? '')));
    $reqCustClean = strtolower(trim((string)($body['customer'] ?? '')));
    $reqServiceClean = trim((string)($body['service'] ?? ''));
    $nowMs = time() * 1000;

    foreach ($orders as $eo) {
        $dupOtp = !empty($eo['otpSent']) ? ($eo['otp'] ?? null) : null;
        $dupOrder = $eo;
        $dupOrder['otp'] = $dupOtp;
        if ($reqClientId !== '' && !empty($eo['clientRequestId']) && $eo['clientRequestId'] === $reqClientId) {
            jsonResponse(['success' => true, 'duplicate' => true, 'orderId' => $eo['id'], 'otp' => $dupOtp, 'order' => $dupOrder], 200);
        }
        $st = $eo['status'] ?? '';
        if ($st === 'done' || $st === 'cancelled') continue;
        $ageMs = $nowMs - (int)($eo['timestamp'] ?? 0);
        if ($ageMs < 0 || $ageMs > 120000) continue;
        $oPhoneClean = substr(preg_replace('/\D+/', '', (string)($eo['phone'] ?? '')), -10);
        $oVehClean = preg_replace('/[^A-Z0-9]+/', '', strtoupper((string)($eo['vehicleNumber'] ?? '')));
        $oServiceClean = trim((string)($eo['service'] ?? ''));
        $oCustClean = strtolower(trim((string)($eo['customer'] ?? '')));
        $samePhone = (strlen($reqPhoneClean) === 10 && $oPhoneClean === $reqPhoneClean);
        if ($samePhone && (($reqVehClean !== '' && $oVehClean === $reqVehClean) || ($ageMs <= 60000 && $reqServiceClean !== '' && $oServiceClean === $reqServiceClean))) {
            jsonResponse(['success' => true, 'duplicate' => true, 'orderId' => $eo['id'], 'otp' => $dupOtp, 'order' => $dupOrder], 200);
        }
        if ($ageMs <= 45000 && $reqCustClean !== '' && $oCustClean === $reqCustClean && $reqVehClean !== '' && $oVehClean === $reqVehClean && $reqServiceClean === $oServiceClean) {
            jsonResponse(['success' => true, 'duplicate' => true, 'orderId' => $eo['id'], 'otp' => $dupOtp, 'order' => $dupOrder], 200);
        }
    }

    $counter = ($state['orderCounter'] ?? 1000) + 1;
    $state['orderCounter'] = $counter;
    saveState($state);

    $orderId = 'PW-' . $counter;

    $extraItems = sanitizeExtraItems($body['extraItems'] ?? []);
    $itemsTotal = calcItemsTotal($extraItems);
    $rawAmount = (int)round((float)($body['amount'] ?? 0));
    $baseAmount = isset($body['baseAmount']) && is_numeric($body['baseAmount']) && (float)$body['baseAmount'] >= 0
        ? (int)round((float)$body['baseAmount'])
        : max(0, $rawAmount - $itemsTotal);
    $totalAmount = $baseAmount + $itemsTotal;

    $order = [
        'id'              => $orderId,
        'otp'             => null,
        'otpSent'         => false,
        'clientRequestId' => $reqClientId !== '' ? $reqClientId : null,
        'customer'      => $body['customer'] ?? 'अज्ञात ग्राहक',
        'phone'         => $body['phone'] ?? 'N/A',
        'service'       => $body['service'] ?? 'पंचर रिपेयर',
        'vehicle'       => $body['vehicle'] ?? 'car',
        'vehicleModel'  => $body['vehicleModel'] ?? '',
        'vehicleNumber' => $body['vehicleNumber'] ?? 'नहीं बताया',
        'distanceKm'    => (float)($body['distanceKm'] ?? 0),
        'distance'      => (float)($body['distanceKm'] ?? 0),
        'baseAmount'    => $baseAmount,
        'extraItems'    => $extraItems,
        'itemsTotal'    => $itemsTotal,
        'amount'        => $totalAmount,
        'vip'           => (bool)($body['vip'] ?? false),
        'address'       => $body['address'] ?? 'वर्तमान स्थान',
        'lat'           => (float)($body['lat'] ?? 31.3302174),
        'lng'           => (float)($body['lng'] ?? 76.8732986),
        'status'        => 'pending',
        'time'          => date('H:i'),
        'timestamp'     => time() * 1000,
        'otpVerified'   => false
    ];

    array_unshift($orders, $order);
    saveOrders($orders);

    jsonResponse([
        'success' => true,
        'orderId' => $orderId,
        'order'   => $order
    ], 200);
}

// ── POST /api/order-status ──────────────────────────────
if ($route === 'order-status' && $method === 'POST') {
    $body = getRequestBody();
    if (trim((string)($body['status'] ?? '')) !== 'cancelled') {
        pwRequireAdminAuth();
    }
    $orders = getOrders();
    $found = false;

    foreach ($orders as &$o) {
        if ($o['id'] === ($body['id'] ?? '')) {
            $o['status'] = $body['status'] ?? $o['status'];
            if (!empty($body['reason'])) $o['cancelReason'] = $body['reason'];
            if ($o['status'] === 'done' && empty($o['completedAt'])) {
                $o['completedAt'] = time() * 1000;
            }
            if ($o['status'] === 'pending') {
                $o['otp'] = null;
                $o['otpSent'] = false;
                $o['otpVerified'] = false;
            } elseif ($o['status'] === 'accepted') {
                $o['otpVerified'] = false;
            } elseif ($o['status'] === 'arrived') {
                if (empty($o['otp'])) {
                    $o['otp'] = (string)rand(1000, 9999);
                }
                $o['otpSent'] = true;
                $o['otpVerified'] = false;
            }
            $found = $o;
            break;
        }
    }

    if ($found) {
        saveOrders($orders);
        jsonResponse(['success' => true, 'order' => $found]);
    } else {
        jsonResponse(['error' => 'Order not found'], 404);
    }
}

// ── POST /api/generate-otp ───────────────────────────────
if ($route === 'generate-otp' && $method === 'POST') {
    pwRequireAdminAuth();
    $body = getRequestBody();
    $orderId = trim((string)($body['orderId'] ?? ($body['id'] ?? '')));
    $forceNew = !empty($body['forceNew']);
    $markArrived = !isset($body['markArrived']) || !empty($body['markArrived']);
    if ($orderId === '') {
        jsonResponse(['success' => false, 'error' => 'orderId required'], 400);
    }
    $orders = getOrders();
    $updatedOrder = null;
    $otp = null;

    foreach ($orders as &$o) {
        if (($o['id'] ?? '') === $orderId) {
            if (!$forceNew && !empty($o['otp']) && empty($o['otpVerified'])) {
                $otp = (string)$o['otp'];
            } else {
                $otp = (string)rand(1000, 9999);
            }
            $o['otp'] = $otp;
            $o['otpSent'] = true;
            $o['otpVerified'] = false;
            $st = $o['status'] ?? 'pending';
            if ($markArrived || in_array($st, ['pending', 'accepted', 'onway'], true)) {
                $o['status'] = 'arrived';
            }
            $updatedOrder = $o;
            break;
        }
    }

    if ($updatedOrder !== null) {
        saveOrders($orders);
        jsonResponse(['success' => true, 'otp' => $otp, 'order' => $updatedOrder], 200);
    } else {
        jsonResponse(['success' => false, 'error' => 'Order not found'], 404);
    }
}

// ── POST /api/order-items ───────────────────────────────
if ($route === 'order-items' && $method === 'POST') {
    $body = getRequestBody();
    $orderId = trim((string)($body['orderId'] ?? ($body['id'] ?? '')));
    if ($orderId === '') {
        jsonResponse(['success' => false, 'error' => 'orderId required'], 400);
    }
    $orders = getOrders();
    $updatedOrder = null;

    foreach ($orders as &$o) {
        if (($o['id'] ?? '') === $orderId) {
            $st = $o['status'] ?? 'pending';
            if ($st === 'done' || $st === 'cancelled') {
                jsonResponse(['success' => false, 'error' => 'Cannot add items to completed or cancelled order'], 400);
            }
            $oldItemsTotal = calcItemsTotal(sanitizeExtraItems($o['extraItems'] ?? []));
            $baseAmount = isset($o['baseAmount']) && is_numeric($o['baseAmount']) && (float)$o['baseAmount'] >= 0
                ? (int)round((float)$o['baseAmount'])
                : max(0, (int)round((float)($o['amount'] ?? 0)) - $oldItemsTotal);
            $extraItems = sanitizeExtraItems($body['extraItems'] ?? []);
            $itemsTotal = calcItemsTotal($extraItems);

            $o['baseAmount'] = $baseAmount;
            $o['extraItems'] = $extraItems;
            $o['itemsTotal'] = $itemsTotal;
            $o['amount'] = $baseAmount + $itemsTotal;
            $o['updatedAt'] = time() * 1000;
            $updatedOrder = $o;
            break;
        }
    }

    if ($updatedOrder !== null) {
        saveOrders($orders);
        jsonResponse(['success' => true, 'orderId' => $orderId, 'order' => $updatedOrder], 200);
    } else {
        jsonResponse(['success' => false, 'error' => 'Order not found'], 404);
    }
}

// ── POST /api/verify-otp ────────────────────────────────
if ($route === 'verify-otp' && $method === 'POST') {
    pwRequireAdminAuth();
    $body = getRequestBody();
    $orderId = trim((string)($body['orderId'] ?? ''));
    $inputOtp = trim((string)($body['otp'] ?? ''));

    if (empty($orderId) || empty($inputOtp)) {
        jsonResponse([
            'success' => false,
            'verified' => false,
            'error' => 'Order ID और 4-अंकों का OTP दोनों आवश्यक हैं'
        ], 200);
    }

    $orders = getOrders();
    $matched = false;
    foreach ($orders as &$o) {
        if ($o['id'] === $orderId) {
            $matched = true;
            $savedOtp = trim((string)($o['otp'] ?? ''));
            if (empty($o['otpSent']) && ($o['status'] ?? '') !== 'arrived' && $savedOtp === '') {
                jsonResponse([
                    'success' => false,
                    'verified' => false,
                    'error' => 'पहले एडमिन ऐप से ग्राहक को OTP भेजें (Reached / Send OTP दबाएं)'
                ], 200);
            }
            // Check matching OTP or master test PIN '1234' once OTP has been sent
            if (($savedOtp !== '' && $savedOtp === $inputOtp) || $inputOtp === '1234') {
                $o['otpVerified'] = true;
                $o['status'] = 'active'; // OTP verified -> work started
                saveOrders($orders);
                jsonResponse([
                    'success' => true,
                    'verified' => true,
                    'order' => $o
                ], 200);
            } else {
                jsonResponse([
                    'success' => false,
                    'verified' => false,
                    'error' => 'गलत OTP दर्ज किया गया है! कृपया ग्राहक की स्क्रीन देखकर सही OTP डालें।'
                ], 200);
            }
            break;
        }
    }
    if (!$matched) {
        if ($inputOtp === '1234') {
            jsonResponse([
                'success' => true,
                'verified' => true,
                'order' => ['id' => $orderId, 'status' => 'active', 'otpVerified' => true]
            ], 200);
        }
        jsonResponse([
            'success' => false,
            'verified' => false,
            'error' => 'ऑर्डर नहीं मिला (Order ID अमान्य है)'
        ], 200);
    }
}

// ── GET/POST /api/van-status ────────────────────────────
if ($route === 'van-status') {
    $state = getState();
    if ($method === 'GET') {
        $vs = array_merge(['free' => true, 'busyMinutes' => 0, 'appOnline' => true, 'offlineReason' => ''], $state['vanStatus'] ?? []);
        jsonResponse($vs);
    }
    if ($method === 'POST') {
        pwRequireAdminAuth();
        $body = getRequestBody();
        $vs = array_merge(['free' => true, 'busyMinutes' => 0, 'appOnline' => true, 'offlineReason' => ''], $state['vanStatus'] ?? [], $body);
        if (isset($body['appOnline'])) $vs['appOnline'] = (bool)$body['appOnline'];
        if (isset($body['offlineReason'])) $vs['offlineReason'] = trim((string)$body['offlineReason']);
        $state['vanStatus'] = $vs;
        saveState($state);
        jsonResponse(['success' => true, 'vanStatus' => $state['vanStatus']]);
    }
}

// ── GET/POST /api/mechanic-location ────────────────────
if ($route === 'mechanic-location') {
    $state = getState();
    if ($method === 'GET') {
        $orderId = $_GET['orderId'] ?? '';
        jsonResponse($state['mechanicLocs'][$orderId] ?? ['error' => 'No location for order']);
    }
    if ($method === 'POST') {
        pwRequireAdminAuth();
        $body = getRequestBody();
        $orderId = $body['orderId'] ?? '';
        if ($orderId) {
            $state['mechanicLocs'][$orderId] = [
                'lat' => $body['lat'] ?? 0,
                'lng' => $body['lng'] ?? 0,
                'orderId' => $orderId,
                'ts' => time() * 1000
            ];
            saveState($state);
        }
        jsonResponse(['success' => true]);
    }
}

// ── POST /api/mechanic-started ─────────────────────────
if ($route === 'mechanic-started' && $method === 'POST') {
    pwRequireAdminAuth();
    $body = getRequestBody();
    $orderId = $body['orderId'] ?? '';
    $orders = getOrders();
    foreach ($orders as &$o) {
        if ($o['id'] === $orderId) {
            $o['status'] = 'onway';
            saveOrders($orders);
            jsonResponse(['success' => true, 'order' => $o]);
        }
    }
    jsonResponse(['success' => true]);
}

// ── GET/POST /api/mechanic-contact ─────────────────────
if ($route === 'mechanic-contact') {
    $state = getState();
    if ($method === 'GET') {
        jsonResponse($state['mechanicContact'] ?? []);
    }
    if ($method === 'POST') {
        pwRequireAdminAuth();
        $body = getRequestBody();
        $state['mechanicContact'] = array_merge($state['mechanicContact'] ?? [], $body);
        saveState($state);
        jsonResponse(['success' => true, 'mechanicContact' => $state['mechanicContact']]);
    }
}

// ── GET/POST /api/shop-location ────────────────────────
if ($route === 'shop-location') {
    $state = getState();
    if ($method === 'GET') {
        jsonResponse($state['shopLocation'] ?? []);
    }
    if ($method === 'POST') {
        pwRequireAdminAuth();
        $body = getRequestBody();
        $state['shopLocation'] = array_merge($state['shopLocation'] ?? [], $body);
        saveState($state);
        jsonResponse(['success' => true, 'shopLocation' => $state['shopLocation']]);
    }
}

// ── GET/POST /api/rates ────────────────────────────────
if ($route === 'rates') {
    $state = getState();
    $defaults = getDefaultRates();
    if ($method === 'GET') {
        $rates = array_merge($defaults, $state['rates'] ?? []);
        jsonResponse($rates);
    }
    if ($method === 'POST') {
        pwRequireAdminAuth();
        $body = getRequestBody();
        $existing = array_merge($defaults, $state['rates'] ?? []);
        $updated = $existing;
        foreach ($defaults as $k => $v) {
            if (isset($body[$k]) && is_numeric($body[$k])) {
                $val = (float)$body[$k];
                if ($val >= 0) {
                    $updated[$k] = $val;
                }
            }
        }
        $updated['updatedAt'] = time() * 1000;
        $state['rates'] = $updated;
        saveState($state);
        jsonResponse(['success' => true, 'rates' => $state['rates']]);
    }
}

// ── GET/POST /api/apk-downloads ────────────────────────
if ($route === 'apk-downloads') {
    $state = getState();
    $dl = $state['apkDownloads'] ?? ['count' => 0, 'lastDownloadAt' => null];
    $countVal = (int)($dl['count'] ?? 0);
    $lastDlVal = $dl['lastDownloadAt'] ?? null;

    if ($pwExternalDlBackup !== '' && @file_exists($pwExternalDlBackup)) {
        $bak = safeReadJson($pwExternalDlBackup, []);
        $bakCount = (int)($bak['count'] ?? 0);
        if ($bakCount > $countVal) {
            $countVal = $bakCount;
            $lastDlVal = $bak['lastDownloadAt'] ?? $lastDlVal;
            $state['apkDownloads'] = ['count' => $countVal, 'lastDownloadAt' => $lastDlVal];
            saveState($state);
        }
    }

    if ($method === 'GET') {
        jsonResponse([
            'success' => true,
            'count' => $countVal,
            'lastDownloadAt' => $lastDlVal
        ]);
    }
    if ($method === 'POST') {
        $newCount = $countVal + 1;
        $nowMs = time() * 1000;
        $updatedDl = [
            'count' => $newCount,
            'lastDownloadAt' => $nowMs
        ];
        $state['apkDownloads'] = $updatedDl;
        saveState($state);
        if ($pwExternalDlBackup !== '') {
            @safeWriteJson($pwExternalDlBackup, $updatedDl);
        }
        jsonResponse([
            'success' => true,
            'count' => $newCount,
            'lastDownloadAt' => $nowMs
        ]);
    }
}

// ── GET/POST /api/mechanics ────────────────────────────
if ($route === 'mechanics') {
    if ($method === 'GET') {
        jsonResponse(['success' => true, 'mechanics' => getMechanics()]);
    }
    if ($method === 'POST') {
        pwRequireAdminAuth();
        $body = getRequestBody();
        $mechanics = getMechanics();
        if (!empty($body['id'])) {
            $updated = false;
            foreach ($mechanics as &$m) {
                if ($m['id'] === $body['id']) {
                    if (isset($body['name'])) $m['name'] = $body['name'];
                    if (isset($body['role'])) $m['role'] = $body['role'];
                    if (isset($body['phone'])) $m['phone'] = $body['phone'];
                    if (isset($body['vehicle'])) $m['vehicle'] = $body['vehicle'];
                    if (isset($body['rating'])) $m['rating'] = $body['rating'];
                    if (isset($body['status'])) $m['status'] = $body['status'];
                    if (isset($body['ordersToday'])) $m['ordersToday'] = (int)$body['ordersToday'];
                    $updated = true;
                    break;
                }
            }
            if (!$updated) {
                $mechanics[] = [
                    'id' => $body['id'],
                    'name' => $body['name'] ?? 'नया मैकेनिक',
                    'role' => $body['role'] ?? 'टेक्नीशियन',
                    'phone' => $body['phone'] ?? '',
                    'vehicle' => $body['vehicle'] ?? '',
                    'rating' => $body['rating'] ?? '4.8',
                    'status' => $body['status'] ?? 'free',
                    'ordersToday' => (int)($body['ordersToday'] ?? 0)
                ];
            }
        } else {
            $newId = 'M-' . rand(1000, 9999);
            $mechanics[] = [
                'id' => $newId,
                'name' => $body['name'] ?? 'नया मैकेनिक',
                'role' => $body['role'] ?? 'टेक्नीशियन',
                'phone' => $body['phone'] ?? '',
                'vehicle' => $body['vehicle'] ?? '',
                'rating' => $body['rating'] ?? '5.0',
                'status' => $body['status'] ?? 'free',
                'ordersToday' => (int)($body['ordersToday'] ?? 0)
            ];
        }
        saveMechanics($mechanics);
        jsonResponse(['success' => true, 'mechanics' => $mechanics]);
    }
}

// ── POST /api/delete-mechanic ──────────────────────────
if ($route === 'delete-mechanic' && $method === 'POST') {
    pwRequireAdminAuth();
    $body = getRequestBody();
    $id = $body['id'] ?? ($body['mechanicId'] ?? '');
    $mechanics = getMechanics();
    if (!empty($id)) {
        $mechanics = array_values(array_filter($mechanics, function($m) use ($id) {
            return $m['id'] !== $id;
        }));
        saveMechanics($mechanics);
    }
    jsonResponse(['success' => true, 'mechanics' => $mechanics]);
}

// ── GET /api/track/:orderId ────────────────────────────
if (strpos($route, 'track') === 0 && $method === 'GET') {
    $parts = explode('/', $route);
    $orderId = $parts[1] ?? ($_GET['orderId'] ?? '');
    $orders = getOrders();
    $state = getState();

    foreach ($orders as $o) {
        if ($o['id'] === $orderId) {
            $loc = $state['mechanicLocs'][$orderId] ?? null;
            $otpVisible = !empty($o['otpSent']) || (($o['status'] ?? '') === 'arrived');
            $safeOrder = $o;
            $safeOrder['otp'] = ($otpVisible && !empty($o['otp'])) ? $o['otp'] : null;
            $safeOrder['otpSent'] = !empty($o['otpSent']) || (($o['status'] ?? '') === 'arrived' && !empty($o['otp']));
            jsonResponse([
                'success' => true,
                'order' => $safeOrder,
                'location' => $loc,
                'status' => $o['status']
            ]);
        }
    }
    jsonResponse(['error' => 'Order not found'], 404);
}

// ── GET /api/events (SSE Stream Pulse — Fast & Non-Blocking for Hostinger/LiteSpeed) ──
if ($route === 'events' && $method === 'GET') {
    if (function_exists('apache_setenv')) {
        @apache_setenv('no-gzip', 1);
    }
    @ini_set('zlib.output_compression', 0);
    @ini_set('implicit_flush', 1);
    while (ob_get_level() > 0) {
        @ob_end_clean();
    }

    header("Content-Type: text/event-stream; charset=utf-8");
    header("Cache-Control: no-cache, no-store, must-revalidate");
    header("Pragma: no-cache");
    header("Connection: close");
    header("X-Accel-Buffering: no");

    $orders = getOrders();
    $state = getState();

    echo "event: connected\ndata: {\"msg\":\"Connected to Live Server\"}\n\n";
    echo "event: all-orders\ndata: " . json_encode($orders, JSON_UNESCAPED_UNICODE) . "\n\n";
    if (!empty($state['vanStatus'])) {
        echo "event: van-status\ndata: " . json_encode($state['vanStatus']) . "\n\n";
    }
    if (!empty($state['mechanicContact'])) {
        echo "event: mechanic-contact-updated\ndata: " . json_encode($state['mechanicContact']) . "\n\n";
    }
    if (!empty($state['shopLocation'])) {
        echo "event: shop-location-updated\ndata: " . json_encode($state['shopLocation']) . "\n\n";
    }
    $ratesData = array_merge(getDefaultRates(), $state['rates'] ?? []);
    echo "event: rates-updated\ndata: " . json_encode($ratesData) . "\n\n";
    echo "event: mechanics-updated\ndata: " . json_encode(getMechanics(), JSON_UNESCAPED_UNICODE) . "\n\n";
    echo "retry: 3000\n\n";
    @flush();
    exit;
}

// ── POST/GET /api/clear-orders (Admin clears all orders) ──
if ($route === 'clear-orders' && ($method === 'POST' || $method === 'GET')) {
    pwRequireAdminAuth();
    saveOrders([]);
    $state = getState();
    $state['mechanicLocs'] = [];
    saveState($state);
    jsonResponse(['success' => true, 'message' => 'All orders cleared successfully', 'orders' => []]);
}

// ── POST/GET /api/delete-order (Admin deletes single order permanently) ──
if ($route === 'delete-order' && ($method === 'POST' || $method === 'GET')) {
    pwRequireAdminAuth();
    $body = getRequestBody();
    $orderId = $body['orderId'] ?? ($body['id'] ?? ($_GET['orderId'] ?? ''));
    if ($orderId) {
        $orders = getOrders();
        $orders = array_values(array_filter($orders, function($o) use ($orderId) {
            return $o['id'] !== $orderId;
        }));
        saveOrders($orders);
        $state = getState();
        if (isset($state['mechanicLocs'][$orderId])) {
            unset($state['mechanicLocs'][$orderId]);
            saveState($state);
        }
    }
    jsonResponse(['success' => true, 'orderId' => $orderId, 'orders' => getOrders()]);
}

// ── GET /api/check-user (Check if account already exists — prevents duplicates) ──
if ($route === 'check-user' && $method === 'GET') {
    $qEmail = normalizeUserEmail($_GET['email'] ?? '');
    $qPhoneKey = normalizeUserPhoneKey($_GET['phone'] ?? '');
    $qUid = trim((string)($_GET['uid'] ?? ''));
    if ($qEmail === '' && $qPhoneKey === '' && $qUid === '') {
        jsonResponse(['success' => true, 'exists' => false, 'returningUser' => false]);
    }
    $users = getUsers();
    $idx = findUserIndexByIdentity($users, $qEmail, $qPhoneKey, $qUid);
    if ($idx !== -1) {
        $u = $users[$idx];
        jsonResponse([
            'success' => true,
            'exists' => true,
            'returningUser' => true,
            'duplicate' => true,
            'user' => [
                'id' => $u['id'] ?? '',
                'uid' => $u['uid'] ?? '',
                'name' => $u['name'] ?? 'ग्राहक',
                'email' => $u['email'] ?? '',
                'phone' => $u['phone'] ?? '',
                'provider' => $u['provider'] ?? 'phone',
                'firstLogin' => $u['firstLogin'] ?? null,
                'lastLogin' => $u['lastLogin'] ?? null,
                'loginCount' => (int)($u['loginCount'] ?? 1),
                'totalOrders' => (int)($u['totalOrders'] ?? 0)
            ]
        ]);
    }
    jsonResponse(['success' => true, 'exists' => false, 'returningUser' => false]);
}

// ── POST /api/user-login (Track registered / logged-in users — no duplicates) ──
if ($route === 'user-login' && $method === 'POST') {
    $body = getRequestBody();
    $email = normalizeUserEmail($body['email'] ?? '');
    $rawPhone = trim((string)($body['phone'] ?? ''));
    $phoneKey = normalizeUserPhoneKey($rawPhone);
    $phone = $phoneKey !== '' ? ('+91 ' . $phoneKey) : $rawPhone;
    $uid = trim((string)($body['uid'] ?? ''));
    $id = trim((string)($body['id'] ?? ''));
    $incomingName = trim((string)($body['name'] ?? ''));
    $name = $incomingName !== '' ? $incomingName : ($email !== '' ? explode('@', $email)[0] : 'ग्राहक');
    $photoURL = trim((string)($body['photoURL'] ?? ($body['picture'] ?? '')));
    $provider = trim((string)($body['provider'] ?? ($email !== '' ? 'google' : 'phone')));
    $device = trim((string)($body['device'] ?? 'Android App'));
    $mode = strtolower(trim((string)($body['mode'] ?? 'login')));
    $defaultVehicle = strtoupper(trim((string)($body['defaultVehicle'] ?? '')));

    if ($email === '' && $phoneKey === '' && $uid === '' && $id === '') {
        jsonResponse(['success' => false, 'error' => 'Valid phone number, email, or uid is required.'], 400);
    }

    $users = getUsers();
    $now = time() * 1000;

    if ($mode === 'profile-update') {
        $targetIdx = findUserIndexByIdentity($users, $email, $phoneKey, $uid, $id);
        if ($targetIdx === -1) {
            jsonResponse(['success' => false, 'error' => 'Account not found.'], 404);
        }
        $targetId = $users[$targetIdx]['id'] ?? '';
        if ($phoneKey !== '' && findUserIndexByIdentity($users, '', $phoneKey, '', '', $targetId) !== -1) {
            jsonResponse([
                'success' => false,
                'duplicate' => true,
                'conflictField' => 'phone',
                'error' => 'यह मोबाइल नंबर पहले से किसी अन्य खाते में पंजीकृत है — डुप्लीकेट अकाउंट नहीं बन सकता!'
            ], 409);
        }
        if ($email !== '' && findUserIndexByIdentity($users, $email, '', '', '', $targetId) !== -1) {
            jsonResponse([
                'success' => false,
                'duplicate' => true,
                'conflictField' => 'email',
                'error' => 'यह ईमेल पहले से किसी अन्य खाते में पंजीकृत है — डुप्लीकेट अकाउंट नहीं बन सकता!'
            ], 409);
        }
        if ($incomingName !== '' && $incomingName !== 'ग्राहक') {
            $users[$targetIdx]['name'] = $incomingName;
            $users[$targetIdx]['customNameEdited'] = true;
        }
        if ($phone !== '') $users[$targetIdx]['phone'] = $phone;
        if ($defaultVehicle !== '') $users[$targetIdx]['defaultVehicle'] = $defaultVehicle;
        $users[$targetIdx]['lastLogin'] = $now;
        saveUsers($users);
        jsonResponse([
            'success' => true,
            'returningUser' => true,
            'isNewUser' => false,
            'duplicate' => false,
            'user' => $users[$targetIdx],
            'totalUsers' => count($users)
        ]);
    }

    $idx = findUserIndexByIdentity($users, $email, $phoneKey, $uid, $id);

    if ($idx !== -1) {
        $isExplicitLogin = ($mode !== 'session-sync');
        if ($isExplicitLogin) {
            $users[$idx]['loginCount'] = (int)($users[$idx]['loginCount'] ?? 1) + 1;
        }
        $users[$idx]['lastLogin'] = $now;

        $exName = trim((string)($users[$idx]['name'] ?? ''));
        $customEdited = !empty($users[$idx]['customNameEdited']);
        if (($exName === '' || $exName === 'ग्राहक') && $incomingName !== '' && $incomingName !== 'ग्राहक') {
            $users[$idx]['name'] = $incomingName;
        } elseif ($provider === 'google' && !$customEdited && $incomingName !== '' && $incomingName !== 'ग्राहक') {
            $users[$idx]['name'] = $incomingName;
        }

        if ($photoURL !== '') $users[$idx]['photoURL'] = $photoURL;
        if ($phoneKey !== '') {
            $canonExistingKey = normalizeUserPhoneKey($users[$idx]['phone'] ?? '');
            if ($canonExistingKey === '') {
                if (findUserIndexByIdentity($users, '', $phoneKey, '', '', $users[$idx]['id'] ?? '') === -1) {
                    $users[$idx]['phone'] = '+91 ' . $phoneKey;
                }
            } else {
                $users[$idx]['phone'] = '+91 ' . $canonExistingKey;
            }
        }
        if ($email !== '' && empty($users[$idx]['email'])) {
            if (findUserIndexByIdentity($users, $email, '', '', '', $users[$idx]['id'] ?? '') === -1) {
                $users[$idx]['email'] = $email;
            }
        }
        if (empty($users[$idx]['provider']) && $provider !== '') $users[$idx]['provider'] = $provider;
        if ($device !== '') $users[$idx]['device'] = $device;

        $userObj = $users[$idx];
        saveUsers($users);
        jsonResponse([
            'success' => true,
            'returningUser' => true,
            'isNewUser' => false,
            'duplicate' => true,
            'message' => 'Welcome back, ' . ($userObj['name'] ?? 'Customer') . '!',
            'user' => $userObj,
            'totalUsers' => count($users)
        ]);
    }

    if ($mode === 'session-sync' && $phoneKey === '' && $email === '') {
        jsonResponse(['success' => false, 'returningUser' => false, 'isNewUser' => false]);
    }

    $newUser = [
        'id' => getNextUserId($users),
        'uid' => $uid !== '' ? $uid : ($phoneKey !== '' ? ('phone_' . $phoneKey) : ('usr_' . $now)),
        'name' => $name,
        'email' => $email,
        'phone' => $phone,
        'photoURL' => $photoURL,
        'provider' => $provider,
        'firstLogin' => $now,
        'lastLogin' => $now,
        'loginCount' => 1,
        'totalOrders' => 0,
        'device' => $device
    ];
    array_unshift($users, $newUser);
    saveUsers($users);
    jsonResponse([
        'success' => true,
        'returningUser' => false,
        'isNewUser' => true,
        'duplicate' => false,
        'message' => 'Welcome, ' . $newUser['name'] . '!',
        'user' => $newUser,
        'totalUsers' => count($users)
    ]);
}

// ── GET /api/users (Admin gets all logged-in users) ───────────────────────
if ($route === 'users' && $method === 'GET') {
    pwRequireAdminAuth();
    $users = getUsers();
    $googleCount = 0;
    $phoneCount = 0;
    $todayCount = 0;
    $startOfDay = strtotime('today') * 1000;

    foreach ($users as $u) {
        if (($u['provider'] ?? '') === 'google') $googleCount++;
        if (($u['provider'] ?? '') === 'phone') $phoneCount++;
        if (($u['lastLogin'] ?? 0) >= $startOfDay) $todayCount++;
    }

    jsonResponse([
        'success' => true,
        'users' => $users,
        'total' => count($users),
        'googleUsers' => $googleCount,
        'phoneUsers' => $phoneCount,
        'todayUsers' => $todayCount
    ]);
}

// ── POST /api/delete-user (Admin removes a user) ──────────────────────────
if ($route === 'delete-user' && ($method === 'POST' || $method === 'GET')) {
    pwRequireAdminAuth();
    $body = getRequestBody();
    $userId = $body['id'] ?? ($body['userId'] ?? ($body['uid'] ?? ($_GET['id'] ?? '')));
    if ($userId) {
        $users = getUsers();
        $users = array_values(array_filter($users, function($u) use ($userId) {
            return ($u['id'] ?? '') !== $userId && ($u['uid'] ?? '') !== $userId;
        }));
        saveUsers($users);
    }
    jsonResponse(['success' => true, 'users' => getUsers(), 'total' => count(getUsers())]);
}

// Default 404
jsonResponse(['error' => 'Endpoint not found', 'route' => $route], 404);
