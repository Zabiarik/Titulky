const express = require('express');
const cors = require('cors');
const axios = require('axios');
const translate = require('google-translate-api-x');

const app = express();
app.use(cors());

process.on('uncaughtException', (err) => console.error('Nezachytaná chyba:', err));
process.on('unhandledRejection', (err) => console.error('Nezachytaný promise:', err));

const cache = new Map();
const MAX_CACHE_ITEMS = 15;

function saveToCache(key, value) {
    if (cache.size >= MAX_CACHE_ITEMS) {
        const oldestKey = cache.keys().next().value;
        cache.delete(oldestKey);
    }
    cache.set(key, value);
}

function formatTwoLines(text) {
    let formatted = text.replace(/\s+-\s+/g, '\n- ');
    if (formatted.includes('\n')) return formatted;
    if (formatted.length <= 42) return formatted;

    const middle = Math.floor(formatted.length / 2);
    let bestSplit = -1;
    let minDistance = formatted.length;

    for (let i = 0; i < formatted.length; i++) {
        if (formatted[i] === ' ') {
            const distance = Math.abs(i - middle);
            if (distance < minDistance) {
                minDistance = distance;
                bestSplit = i;
            }
        }
    }

    if (bestSplit !== -1) {
        return formatted.slice(0, bestSplit) + '\n' + formatted.slice(bestSplit + 1);
    }
    return formatted;
}

// Preklad jednej dávky cez Gemini 2.5 Flash
async function translateBatchWithGemini(batch, apiKey) {
    const numberedInput = batch.map((line, idx) => `[${idx}] ${line}`).join('\n');
    const prompt = `Si profesionálny prekladateľ filmových a seriálových titulkov do slovenčiny.
Prelož nasledujúce repliky do prirodzenej, hovorovej a pútavej slovenčiny. Zachovaj filmový slang, emócie a kontext dialógu.
DÔLEŽITÉ PRAVIDLÁ:
- Každý riadok začína značkou [číslo]. Zachovaj PRESNE rovnaké číslovanie [0], [1], [2]...
- Nespájaj riadky dokopy a žiadny riadok nevynechaj.
- Nepíš žiadny úvod ani vysvetlenia, vráť iba preložené riadky so značkami.

Text na preklad:
${numberedInput}`;

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
    const response = await axios.post(url, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.3 }
    }, { timeout: 25000 });

    const outputText = response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const resultMap = new Map();

    for (const line of outputText.split(/\r?\n/)) {
        const match = line.match(/^\[(\d+)\]\s*(.+)$/);
        if (match) {
            resultMap.set(parseInt(match[1], 10), match[2].trim());
        }
    }

    return batch.map((orig, idx) => resultMap.get(idx) || orig);
}

// Záložný preklad cez Google Translate
async function translateBatchWithGoogle(batch) {
    const SEPARATOR = ' \n@@@\n ';
    const joined = batch.join(SEPARATOR);
    const result = await translate(joined, { to: 'sk', autoCorrect: false });
    const splitBack = result.text.split(/\s*@@@\s*/);
    return batch.map((orig, idx) => (splitBack[idx] ? splitBack[idx].trim() : orig));
}

const manifest = {
    id: 'org.nuvio.sk.autotranslate',
    version: '2.0.0',
    name: 'SK Auto-Prekladač Titulkov (AI)',
    description: 'Filmový preklad titulkov do slovenčiny pomocou Gemini AI',
    resources: ['subtitles'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: []
};

app.get('/', (req, res) => {
    const mode = process.env.GEMINI_API_KEY ? 'Gemini AI (aktívny)' : 'Google Translate (záložný režim)';
    res.send(`Nuvio SK Translator v2.0.0 beží OK | Režim: ${mode} | V pamäti: ${cache.size}/${MAX_CACHE_ITEMS}`);
});

app.get('/manifest.json', (req, res) => {
    res.json(manifest);
});

app.get('/subtitles/:type/:id/:extra?.json', async (req, res) => {
    const { type, id } = req.params;
    const baseUrl = `https://${req.get('host')}`;

    try {
        const osUrl = `https://opensubtitles-v3.strem.io/subtitles/${type}/${id}.json`;
        const response = await axios.get(osUrl, {
            timeout: 6000,
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        const allSubs = response.data.subtitles || [];

        let selectedSubs = allSubs.filter(s => s.lang === 'eng' || s.lang === 'en');
        if (selectedSubs.length === 0) {
            selectedSubs = allSubs.filter(s => !['slk', 'sk', 'cze', 'cs'].includes(s.lang));
        }

        const topSubs = selectedSubs.slice(0, 3);

        const translatedList = topSubs.map((sub, index) => ({
            id: `sk-ai-${index}-${sub.lang || 'orig'}`,
            lang: 'slk',
            url: `${baseUrl}/translate.srt?source=${encodeURIComponent(sub.url)}`
        }));

        res.json({ subtitles: translatedList });
    } catch (error) {
        console.error('Chyba pri hľadaní titulkov:', error.message);
        res.json({ subtitles: [] });
    }
});

app.get('/translate.srt', async (req, res) => {
    const sourceUrl = req.query.source;
    if (!sourceUrl) return res.status(400).send('Chýba URL titulkov');

    if (cache.has(sourceUrl)) {
        res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
        return res.send(cache.get(sourceUrl));
    }

    try {
        const srtResponse = await axios.get(sourceUrl, {
            timeout: 8000,
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        const rawSrt = srtResponse.data;

        const blocks = rawSrt.trim().split(/\r?\n\r?\n/);
        const textsToTranslate = [];
        const metadata = [];

        for (const block of blocks) {
            const lines = block.split(/\r?\n/);
            if (lines.length >= 3) {
                metadata.push({
                    index: lines[0].trim(),
                    timecode: lines[1].trim()
                });
                const cleanText = lines.slice(2).join(' ').replace(/<[^>]*>/g, '');
                textsToTranslate.push(cleanText);
            }
        }

        const apiKey = process.env.GEMINI_API_KEY;
        const maxChars = apiKey ? 9000 : 4200;
        const batches = [];
        let currentBatch = [];
        let currentLength = 0;

        for (const text of textsToTranslate) {
            if (currentLength + text.length > maxChars && currentBatch.length > 0) {
                batches.push(currentBatch);
                currentBatch = [];
                currentLength = 0;
            }
            currentBatch.push(text);
            currentLength += text.length + 10;
        }
        if (currentBatch.length > 0) batches.push(currentBatch);

        const translatedTexts = [];
        for (const batch of batches) {
            let translatedBatch;
            if (apiKey) {
                try {
                    translatedBatch = await translateBatchWithGemini(batch, apiKey);
                } catch (geminiErr) {
                    console.error('Gemini zlyhalo, prepínam na záložný Google Translate:', geminiErr.message);
                    translatedBatch = await translateBatchWithGoogle(batch);
                }
            } else {
                translatedBatch = await translateBatchWithGoogle(batch);
            }

            for (const line of translatedBatch) {
                translatedTexts.push(formatTwoLines(line));
            }
        }

        let finalSrt = '';
        for (let i = 0; i < metadata.length; i++) {
            finalSrt += `${metadata[i].index}\n${metadata[i].timecode}\n${translatedTexts[i]}\n\n`;
        }

        saveToCache(sourceUrl, finalSrt);

        res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
        res.send(finalSrt);
    } catch (error) {
        console.error('Chyba pri preklade:', error.message);
        res.status(500).send('Preklad zlyhal.');
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Nuvio SK Translator v2.0.0 beží na porte ${PORT}`);
});
