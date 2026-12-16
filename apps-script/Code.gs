/**
 * Чеки → Google Drive. Бекенд для PWA «Чеки».
 *
 * Розгортання: Deploy → New deployment → Web app,
 *   Execute as: Me, Who has access: Anyone.
 * Доступ захищений секретним ключем (Script Properties → RECEIPTS_KEY),
 * який знає лише застосунок на телефоні.
 *
 * Перший запуск: виберіть функцію setup і натисніть Run.
 * У журналі (Execution log) з'являться ключ і посилання на папку.
 */

var ROOT_FOLDER_NAME = 'Чеки';
var APP_URL = 'https://maksgithub.github.io/cheky/';
var INVITE_TTL_HOURS = 24;
var MAX_BYTES = 15 * 1024 * 1024; // 15 МБ на одне фото
var ALLOWED_MIME = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/heic': 'heic',
  'image/webp': 'webp',
  'application/pdf': 'pdf'
};

/** Запустіть один раз вручну. Повторний запуск ключ не змінює. */
function setup() {
  var props = PropertiesService.getScriptProperties();

  var folderId = props.getProperty('FOLDER_ID');
  var folder = null;
  if (folderId) {
    try { folder = DriveApp.getFolderById(folderId); } catch (err) { folder = null; }
  }
  if (!folder) {
    var found = DriveApp.getRootFolder().getFoldersByName(ROOT_FOLDER_NAME);
    folder = found.hasNext() ? found.next() : DriveApp.createFolder(ROOT_FOLDER_NAME);
    props.setProperty('FOLDER_ID', folder.getId());
  }

  var key = props.getProperty('RECEIPTS_KEY');
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
    props.setProperty('RECEIPTS_KEY', key);
  }

  Logger.log('Папка: ' + folder.getUrl());
  Logger.log('Ключ для застосунку: ' + key);
}

/** Якщо ключ потрапив до сторонніх: запустіть, і старий перестане працювати. */
function rotateKey() {
  PropertiesService.getScriptProperties().deleteProperty('RECEIPTS_KEY');
  setup();
}

/**
 * Одноразове запрошення для нового телефона. Запустіть і відкрийте посилання
 * з журналу на комп'ютері: там буде QR-код. Діє 24 год і лише на один телефон.
 */
function createInvite() {
  var token = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  PropertiesService.getScriptProperties()
    .setProperty('INVITE_' + token, String(Date.now() + INVITE_TTL_HOURS * 3600 * 1000));
  Logger.log('QR для телефона (відкрийте на комп\'ютері): ' + APP_URL + 'invite.html#' + token);
  return token;
}

function redeemInvite_(token) {
  if (!token || !/^[0-9a-f]{16}$/.test(token)) return json_({ ok: false, error: 'bad_invite' });
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var props = PropertiesService.getScriptProperties();
    var name = 'INVITE_' + token;
    var expires = Number(props.getProperty(name) || 0);
    if (!expires) return json_({ ok: false, error: 'bad_invite' });
    props.deleteProperty(name); // одноразове
    if (expires < Date.now()) return json_({ ok: false, error: 'expired_invite' });
    return json_({ ok: true, key: props.getProperty('RECEIPTS_KEY') });
  } finally {
    lock.releaseLock();
  }
}

/** Перевірка, що веб-застосунок живий (відкрийте URL /exec у браузері). */
function doGet() {
  return json_({ ok: true, service: 'receipts' });
}

/**
 * Тіло запиту (Content-Type: text/plain, щоб не було CORS preflight):
 * { key, data: base64, mime, takenAt?: ISO, note?: string, part?: n, parts?: n, batch?: string }
 */
function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.action === 'redeem') return redeemInvite_(body.invite);
    var props = PropertiesService.getScriptProperties();
    var expected = props.getProperty('RECEIPTS_KEY');
    if (!expected || body.key !== expected) {
      return json_({ ok: false, error: 'bad_key' });
    }

    var ext = ALLOWED_MIME[body.mime];
    if (!ext) return json_({ ok: false, error: 'bad_type' });
    if (typeof body.data !== 'string' || !body.data) return json_({ ok: false, error: 'no_data' });

    var bytes = Utilities.base64Decode(body.data);
    if (bytes.length > MAX_BYTES) return json_({ ok: false, error: 'too_big' });

    var tz = Session.getScriptTimeZone();
    var when = parseDate_(body.takenAt) || new Date();
    var monthFolder = monthFolder_(Utilities.formatDate(when, tz, 'yyyy-MM'));

    var name = Utilities.formatDate(when, tz, 'yyyy-MM-dd HH-mm-ss');
    var note = cleanNote_(body.note);
    if (note) name += ' ' + note;
    if (body.parts > 1) name += ' (' + body.part + ' з ' + body.parts + ')';
    name += '.' + ext;

    // Захист від дублікатів при повторній відправці з черги.
    var existing = monthFolder.getFilesByName(name);
    if (existing.hasNext()) {
      var dup = existing.next();
      return json_({ ok: true, id: dup.getId(), url: dup.getUrl(), name: name, duplicate: true });
    }

    var blob = Utilities.newBlob(bytes, body.mime, name);
    var file = monthFolder.createFile(blob);
    if (note) file.setDescription(note);

    return json_({ ok: true, id: file.getId(), url: file.getUrl(), name: name });
  } catch (err) {
    return json_({ ok: false, error: 'server', message: String(err && err.message || err) });
  }
}

function rootFolder_() {
  var id = PropertiesService.getScriptProperties().getProperty('FOLDER_ID');
  if (!id) throw new Error('Спочатку запустіть setup()');
  return DriveApp.getFolderById(id);
}

function monthFolder_(label) {
  var root = rootFolder_();
  var it = root.getFoldersByName(label);
  if (it.hasNext()) return it.next();
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    it = root.getFoldersByName(label);
    return it.hasNext() ? it.next() : root.createFolder(label);
  } finally {
    lock.releaseLock();
  }
}

function parseDate_(s) {
  if (!s) return null;
  var d = new Date(s);
  if (isNaN(d.getTime())) return null;
  // Не довіряємо датам з майбутнього чи надто старим.
  var now = Date.now();
  if (d.getTime() > now + 24 * 3600 * 1000 || d.getTime() < now - 365 * 24 * 3600 * 1000) return null;
  return d;
}

function cleanNote_(s) {
  if (!s) return '';
  return String(s).replace(/[\\\/:*?"<>|\n\r\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
