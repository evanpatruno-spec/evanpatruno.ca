/**
 * API DÉDIÉE : CAPTURE ANTI-BOT DES LEADS VERS ZOHO CRM (/crm/v2/Leads)
 * Remplace les Webforms publics Zoho (WebToLeadForm) vulnérables aux bots.
 */

const ALLOWED_ORIGINS = [
    'https://www.evanpatruno.ca',
    'https://evanpatruno.ca',
    'https://dossier.evanpatruno.ca'
];

const ALLOWED_HOSTS = ['www.evanpatruno.ca', 'evanpatruno.ca', 'dossier.evanpatruno.ca'];

const HONEYPOT_FIELDS = ['aG9uZXlwb3Q', 'ep_hf_hp', 'ep_ren_hp', '_ep_hp', 'website_url', 'company_fax'];

const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_MAX_REQUESTS = 5;
const ipBuckets = new Map();

export function computeEpToken(ts, host) {
    const raw = 'ep26|' + String(ts) + '|' + String(host).toLowerCase() + '|qc-rm';
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < raw.length; i++) {
        const c = raw.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return h1.toString(36) + '-' + h2.toString(36);
}

function getWordStats(word) {
    const normalized = word.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const lower = normalized.toLowerCase();
    const vowels = (lower.match(/[aeiouy]/g) || []).length;
    const vowelRatio = lower.length ? vowels / lower.length : 1;

    // Neutraliser les groupes consonantiques courants (français/européens) avant de compter les suites de consonnes
    const stripped = lower.replace(/(sch|chr|str|ntr|tch|ch|ph|th|gn|qu)/g, 'k');
    const consonantRuns = stripped.match(/[^aeiouy]+/g) || [];
    const maxConsonants = consonantRuns.reduce((max, run) => Math.max(max, run.length), 0);

    const rawConsonantRuns = lower.match(/[^aeiouy]+/g) || [];
    const maxRawConsonants = rawConsonantRuns.reduce((max, run) => Math.max(max, run.length), 0);

    return {
        original: word,
        lower,
        length: lower.length,
        vowelRatio,
        maxConsonants,
        maxRawConsonants,
        allLower: word === word.toLowerCase()
    };
}

export function isGibberishName(val) {
    if (!val) return false;
    const trimmed = String(val).trim();
    if (!trimmed || trimmed.includes('@') || trimmed.length < 8) return false;

    const normalized = trimmed.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (!/^[a-zA-Z]+$/.test(normalized)) return false;

    const s = getWordStats(trimmed);
    if (s.vowelRatio === 0) return true;
    if (s.maxConsonants >= 5) return true;
    if (s.length >= 9 && s.vowelRatio < 0.22) return true;
    if (s.length >= 9 && s.allLower && s.maxConsonants >= 4) return true;
    return false;
}

export function isGibberishPair(firstName, lastName) {
    if (isGibberishName(firstName) || isGibberishName(lastName)) return true;

    const f = String(firstName || '').trim();
    const l = String(lastName || '').trim();
    if (!f || !l) return false;

    const fn = f.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const ln = l.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (!/^[a-zA-Z]{8,}$/.test(fn) || !/^[a-zA-Z]{8,}$/.test(ln)) return false;

    if (f === f.toLowerCase() && l === l.toLowerCase()) {
        const sf = getWordStats(f);
        const sl = getWordStats(l);
        if (sf.maxConsonants >= 4 || sl.maxConsonants >= 4 || sf.vowelRatio < 0.30 || sl.vowelRatio < 0.30) {
            return true;
        }
    }
    return false;
}

export function isGibberishDescription(desc) {
    if (!desc) return false;
    const trimmed = String(desc).trim();
    if (trimmed.length >= 22 && !/\s/.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
        return true;
    }
    return false;
}

function isOriginAllowed(req) {
    const origin = String(req.headers.origin || '').toLowerCase().replace(/\/+$/, '');
    const referer = String(req.headers.referer || '').toLowerCase();

    if (origin && ALLOWED_ORIGINS.includes(origin)) return true;
    if (referer) {
        return ALLOWED_ORIGINS.some(allowed => referer === allowed || referer.startsWith(allowed + '/'));
    }
    return false;
}

function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
        return xff.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
    const now = Date.now();
    if (ipBuckets.size > 500) {
        for (const [key, entry] of ipBuckets.entries()) {
            if (now - entry.windowStart > RATE_WINDOW_MS) {
                ipBuckets.delete(key);
            }
        }
    }

    const current = ipBuckets.get(ip);
    if (!current || now - current.windowStart > RATE_WINDOW_MS) {
        ipBuckets.set(ip, { windowStart: now, count: 1 });
        return false;
    }

    current.count += 1;
    return current.count > RATE_MAX_REQUESTS;
}

function parseBody(req) {
    if (!req.body) return {};
    if (typeof req.body === 'string') {
        const trimmed = req.body.trim();
        if (!trimmed) return {};
        if (trimmed.startsWith('{')) {
            try {
                return JSON.parse(trimmed);
            } catch {
                return {};
            }
        }
        return Object.fromEntries(new URLSearchParams(trimmed));
    }
    if (typeof req.body === 'object') return req.body;
    return {};
}

function clean(val) {
    if (val === undefined || val === null) return '';
    return String(val).trim();
}

function wantsJson(req) {
    const accept = String(req.headers.accept || '').toLowerCase();
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    return accept.includes('application/json') || ct.includes('application/json');
}

function sendResponse(req, res, statusCode, payload, filterReason, clientIp) {
    if (filterReason) {
        res.setHeader('X-EP-Status', filterReason);
        if (filterReason.startsWith('filtered-')) {
            console.log('[EP-LEAD-BLOCKED]', filterReason, clientIp || 'unknown');
        }
    }
    if (wantsJson(req)) {
        return res.status(statusCode).json(payload);
    }
    return res
        .status(statusCode)
        .setHeader('Content-Type', 'text/html; charset=utf-8')
        .send('<!doctype html><meta charset="utf-8"><title>OK</title>OK');
}

export default async function handler(req, res) {
    const reqOrigin = String(req.headers.origin || '');
    const corsOrigin = ALLOWED_ORIGINS.includes(reqOrigin.toLowerCase()) ? reqOrigin : 'https://www.evanpatruno.ca';

    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Expose-Headers', 'X-EP-Status');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') return res.status(200).end();

    if (req.method === 'GET') {
        return res.status(200).json({
            status: 'ready',
            zohoConfigured: Boolean(
                process.env.ZOHO_REFRESH_TOKEN &&
                process.env.ZOHO_CLIENT_ID &&
                process.env.ZOHO_CLIENT_SECRET
            )
        });
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const clientIp = getClientIp(req);
    const data = parseBody(req);

    // Couche 1 : Origin / Referer
    if (!isOriginAllowed(req)) {
        return sendResponse(req, res, 200, { ok: true }, 'filtered-origin', clientIp);
    }

    // Couche 2 : Honeypots
    for (const hp of HONEYPOT_FIELDS) {
        if (clean(data[hp])) {
            return sendResponse(req, res, 200, { ok: true }, 'filtered-honeypot', clientIp);
        }
    }

    // Couche 3 : Jeton JS dynamique + délai humain + interaction
    const epHost = clean(data._ep_host).toLowerCase();
    const epTsStr = clean(data._ep_ts);
    const epTok = clean(data._ep_tok);
    const epHi = clean(data._ep_hi);

    if (!ALLOWED_HOSTS.includes(epHost) || !/^\d{10,15}$/.test(epTsStr)) {
        return sendResponse(req, res, 200, { ok: true }, 'filtered-token', clientIp);
    }
    if (epTok !== computeEpToken(epTsStr, epHost)) {
        return sendResponse(req, res, 200, { ok: true }, 'filtered-token', clientIp);
    }

    const elapsed = Date.now() - Number(epTsStr);
    if (!Number.isFinite(elapsed) || elapsed < 1500 || elapsed > 43200000) {
        return sendResponse(req, res, 200, { ok: true }, 'filtered-speed', clientIp);
    }

    if (epHi !== '1') {
        return sendResponse(req, res, 200, { ok: true }, 'filtered-no-interaction', clientIp);
    }

    // Couche 4 : Rate-limit mémoire par IP
    if (isRateLimited(clientIp)) {
        return sendResponse(req, res, 200, { ok: true }, 'filtered-ratelimit', clientIp);
    }

    // Couche 5 : Détecteur de charabia robot & contact minimal
    const firstName = clean(data['First Name'] ?? data.firstName ?? data.prenom);
    const lastName = clean(data['Last Name'] ?? data.lastName ?? data.nom);
    const rawEmail = clean(data.Email ?? data.email);
    const rawPhone = clean(data.Phone ?? data.Mobile ?? data.phone ?? data.mobile ?? data.telephone);
    const rawDesc = clean(data.Description ?? data.description ?? data.message);

    if (isGibberishPair(firstName, lastName) || isGibberishDescription(rawDesc)) {
        return sendResponse(req, res, 200, { ok: true }, 'filtered-gibberish', clientIp);
    }

    const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(rawEmail);
    const phoneDigits = rawPhone.replace(/\D/g, '');
    const phoneValid = phoneDigits.length >= 7;

    if (!emailValid && !phoneValid) {
        return sendResponse(req, res, 200, { ok: true }, 'filtered-empty', clientIp);
    }

    try {
        const tokenParams = new URLSearchParams();
        tokenParams.append('refresh_token', process.env.ZOHO_REFRESH_TOKEN?.trim() || '');
        tokenParams.append('client_id', process.env.ZOHO_CLIENT_ID?.trim() || '');
        tokenParams.append('client_secret', process.env.ZOHO_CLIENT_SECRET?.trim() || '');
        tokenParams.append('grant_type', 'refresh_token');

        const tokenResp = await fetch('https://accounts.zoho.com/oauth/v2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: tokenParams.toString()
        });
        const tokenData = await tokenResp.json();
        const accessToken = tokenData.access_token;
        const apiDomain = tokenData.api_domain || 'https://www.zohoapis.com';

        if (!accessToken) {
            console.error('[EP-LEAD-AUTH-ERROR]', tokenData);
            return sendResponse(
                req,
                res,
                wantsJson(req) ? 502 : 200,
                { ok: false, error: 'Zoho auth failed' },
                'error-auth',
                clientIp
            );
        }

        const pagePath = clean(data._ep_page);
        let finalDescription = rawDesc;
        if (pagePath && !finalDescription.includes(`[Page: ${pagePath}]`)) {
            finalDescription = finalDescription
                ? `${finalDescription}\n[Page: ${pagePath}]`
                : `[Page: ${pagePath}]`;
        }

        const nlRaw = String(data.LEADCF109 ?? data.newsletter ?? '').trim().toLowerCase();
        const infolettres = ['on', 'true', '1', 'yes', 'oui'].includes(nlRaw);

        const leadRecord = {
            Last_Name: lastName || firstName || (emailValid ? rawEmail : 'Prospect Web'),
            Le_client_veut: clean(data.LEADCF5 ?? data.project) || 'CONTACT',
            Origine_du_Contact: clean(data.LEADCF7 ?? data.source) || 'CONTACT_DIRECT',
            Infolettres: infolettres
        };

        if (firstName) leadRecord.First_Name = firstName;
        if (emailValid) leadRecord.Email = rawEmail;
        if (rawPhone) leadRecord.Phone = rawPhone;
        if (finalDescription) leadRecord.Description = finalDescription;

        const zohoResp = await fetch(`${apiDomain}/crm/v2/Leads`, {
            method: 'POST',
            headers: {
                'Authorization': `Zoho-oauthtoken ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                data: [leadRecord],
                trigger: ['approval', 'workflow', 'blueprint']
            })
        });

        const zohoJson = await zohoResp.json();
        const item = zohoJson?.data?.[0];

        if (!zohoResp.ok || !item || item.status === 'error') {
            console.error('[EP-LEAD-ZOHO-ERROR]', JSON.stringify(zohoJson));
            return sendResponse(
                req,
                res,
                wantsJson(req) ? 502 : 200,
                { ok: false, error: 'Zoho lead insert failed' },
                'error-zoho',
                clientIp
            );
        }

        return sendResponse(
            req,
            res,
            200,
            { ok: true, status: 'created', id: item.details?.id || null },
            'created',
            clientIp
        );
    } catch (err) {
        console.error('[EP-LEAD-EXCEPTION]', err);
        return sendResponse(
            req,
            res,
            wantsJson(req) ? 500 : 200,
            { ok: false, error: err.message },
            'error-exception',
            clientIp
        );
    }
}
