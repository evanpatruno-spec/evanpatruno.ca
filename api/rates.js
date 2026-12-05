/**
 * API TEMPS RÉEL : TAUX OFFICIELS MULTI-PRÊTS QUÉBEC & BANQUE DU CANADA
 * Remplace les valeurs figées : renvoie live=false si la source est inaccessible ou invalide.
 */

const PRIMARY_URL = 'https://www.multi-prets.com/fr/courtier-hypothecaire-marc-olivier-beaulieu-tanguay/options-hypothecaires/nos-taux/';
const FALLBACK_URL = 'https://www.multi-prets.com/fr/options-hypothecaires/nos-taux/';
const BOC_URL = 'https://www.bankofcanada.ca/valet/observations/V39079/json?recent=1';

function extractQcBlocks(html) {
    const blocks = [];
    const startRe = /<div\b[^>]*class="[^"]*\bprovinceRates\b[^"]*"[^>]*>/gi;
    let match;
    while ((match = startRe.exec(html)) !== null) {
        const tag = match[0];
        if (!/data-province=["']qc["']/i.test(tag)) continue;

        let depth = 1;
        let pos = startRe.lastIndex;
        const divRe = /<\/?div\b[^>]*>/gi;
        divRe.lastIndex = pos;
        let endPos = html.length;

        let innerMatch;
        while ((innerMatch = divRe.exec(html)) !== null) {
            if (innerMatch[0].startsWith('</')) {
                depth--;
                if (depth === 0) {
                    endPos = divRe.lastIndex;
                    break;
                }
            } else if (!innerMatch[0].endsWith('/>')) {
                depth++;
            }
        }
        blocks.push(html.slice(match.index, endPos));
        startRe.lastIndex = endPos;
    }
    return blocks;
}

function cleanText(raw) {
    return raw
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;|&#160;/gi, ' ')
        .replace(/&#039;|&apos;/gi, "'")
        .replace(/&amp;/gi, '&')
        .replace(/\s+/g, ' ')
        .trim();
}

function parsePct(str) {
    if (!str) return null;
    const m = String(str).replace(',', '.').match(/(\d+(?:\.\d+)?)\s*%/);
    if (!m) return null;
    const val = parseFloat(m[1]);
    if (!Number.isFinite(val) || val < 1.0 || val > 15.0) return null;
    return Math.round(val * 100) / 100;
}

function splitColumns(blockHtml) {
    // Chaque tableau Multi-Prêts contient des colonnes (<div class="col...">) avec un <h3> et des <p>
    const cols = [];
    const colStartRe = /<div\b[^>]*class="[^"]*\bcol-[^"]*"[^>]*>/gi;
    let m;
    while ((m = colStartRe.exec(blockHtml)) !== null) {
        let depth = 1;
        const divRe = /<\/?div\b[^>]*>/gi;
        divRe.lastIndex = colStartRe.lastIndex;
        let endPos = blockHtml.length;
        let im;
        while ((im = divRe.exec(blockHtml)) !== null) {
            if (im[0].startsWith('</')) {
                depth--;
                if (depth === 0) {
                    endPos = divRe.lastIndex;
                    break;
                }
            } else if (!im[0].endsWith('/>')) {
                depth++;
            }
        }
        const chunk = blockHtml.slice(m.index, endPos);
        const h3 = chunk.match(/<h3\b[^>]*>([\s\S]*?)<\/h3>/i);
        if (h3) {
            const heading = cleanText(h3[1]).toLowerCase();
            const pMatches = Array.from(chunk.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)).map((p) => cleanText(p[1]));
            if (pMatches.length > 0) {
                cols.push({ heading, items: pMatches });
                colStartRe.lastIndex = endPos;
            }
        }
    }
    return cols;
}

function parseMultiPretsHtml(html) {
    const blocks = extractQcBlocks(html);
    if (!blocks.length) return null;

    const rates = {};
    const termMap = [
        { needle: '1 an', exclude: '10 an', keyOur: 'fixe_1an', keyAff: 'affiche_1an' },
        { needle: '2 ans', keyOur: 'fixe_2ans', keyAff: 'affiche_2ans' },
        { needle: '3 ans', keyOur: 'fixe_3ans', keyAff: 'affiche_3ans' },
        { needle: '4 ans', keyOur: 'fixe_4ans', keyAff: 'affiche_4ans' },
        { needle: '5 ans', keyOur: 'fixe_5ans', keyAff: 'affiche_5ans' },
        { needle: '7 ans', keyOur: 'fixe_7ans', keyAff: 'affiche_7ans' },
        { needle: '10 ans', keyOur: 'fixe_10ans', keyAff: 'affiche_10ans' }
    ];

    for (const block of blocks) {
        const cols = splitColumns(block);
        if (cols.length < 3) continue;

        const colTerme = cols.find((c) => c.heading.includes('terme'));
        const colAff = cols.find((c) => c.heading.includes('affich'));
        const colMp = cols.find((c) => c.heading.includes('multi-pr'));
        if (!colTerme || !colAff || !colMp) continue;

        const isFixedTable = colTerme.items.some((t) => t.toLowerCase().includes('1 an') && t.toLowerCase().includes('ferm'));
        if (isFixedTable) {
            for (let i = 0; i < colTerme.items.length; i++) {
                const label = colTerme.items[i].toLowerCase();
                const ourVal = parsePct(colMp.items[i]);
                const affVal = parsePct(colAff.items[i]);
                for (const tm of termMap) {
                    if (tm.exclude && label.includes(tm.exclude)) continue;
                    if (label.includes(tm.needle)) {
                        if (ourVal !== null) rates[tm.keyOur] = ourVal;
                        if (affVal !== null) rates[tm.keyAff] = affVal;
                        break;
                    }
                }
            }
        } else if (colTerme.items.length === 1 && colTerme.items[0].toLowerCase().includes('5 ans')) {
            const varVal = parsePct(colMp.items[0]);
            const primeVal = parsePct(colAff.items[0]);
            if (varVal !== null) rates.variable_5ans = varVal;
            if (primeVal !== null) rates.prime_rate = primeVal;
        }
    }

    const requiredKeys = ['variable_5ans', 'fixe_3ans', 'fixe_4ans', 'fixe_5ans'];
    const allPresent = requiredKeys.every((k) => typeof rates[k] === 'number' && Number.isFinite(rates[k]));
    if (!allPresent) return null;

    return rates;
}

async function fetchMultiPrets() {
    const fetchOpts = {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'fr-CA,fr;q=0.9,en;q=0.8'
        },
        signal: AbortSignal.timeout(9000)
    };

    for (const url of [PRIMARY_URL, FALLBACK_URL]) {
        try {
            const resp = await fetch(url, fetchOpts);
            if (!resp.ok) continue;
            const html = await resp.text();
            const parsed = parseMultiPretsHtml(html);
            if (parsed) {
                return { live: true, source_url: url, rates: parsed };
            }
        } catch (_) {
            // Repli silencieux vers la source secondaire ou live=false
        }
    }
    return { live: false, source_url: PRIMARY_URL, rates: null };
}

async function fetchBocRate() {
    try {
        const resp = await fetch(BOC_URL, { signal: AbortSignal.timeout(7000) });
        if (!resp.ok) return { live: false, rate: null, date_iso: null };
        const data = await resp.json();
        const obs = Array.isArray(data?.observations) ? data.observations : [];
        obs.sort((a, b) => String(a?.d || '').localeCompare(String(b?.d || '')));
        const last = obs[obs.length - 1];
        const rawVal = last?.V39079?.v;
        const val = parseFloat(rawVal);
        if (!Number.isFinite(val) || val < 0 || val > 20) {
            return { live: false, rate: null, date_iso: null };
        }
        return { live: true, rate: Math.round(val * 100) / 100, date_iso: last?.d || null };
    } catch (_) {
        return { live: false, rate: null, date_iso: null };
    }
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }
    if (req.method !== 'GET') {
        return res.status(405).json({ error: 'Méthode non autorisée' });
    }

    const [mpRes, bocRes] = await Promise.all([fetchMultiPrets(), fetchBocRate()]);
    const isLive = Boolean(mpRes.live);

    res.setHeader(
        'Cache-Control',
        isLive ? 'public, s-maxage=1800, stale-while-revalidate=3600' : 'public, s-maxage=120'
    );

    return res.status(200).json({
        live: isLive,
        source_url: mpRes.source_url,
        fetched_at: new Date().toISOString(),
        rates: mpRes.rates,
        boc: bocRes
    });
}
