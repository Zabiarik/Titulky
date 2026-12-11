    const express = require('express');
const cors = require('cors');
const axios = require('axios');
const translate = require('google-translate-api-x');

const app = express();
app.use(cors());

const cache = new Map();

// Funkcia na profesionálne zalomenie dlhších titulkov na 2 vyvážené riadky
function formatTwoLines(text) {
    // 1. Ak sú v jednom bloku dve repliky s pomlčkou (napr. "- Ahoj. - Čau."), dáme ich pod seba
    let formatted = text.replace(/\s+-\s+/g, '\n- ');
    if (formatted.includes('\n')) return formatted;

    // 2. Krátke vety (do 42 znakov) necháme v jednom riadku
    if (formatted.length <= 42) return formatted;

    // 3. Nájdeme medzeru najbližšie k stredu vety a tam text zalomíme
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

const manifest = {
    id: 'org.nuvio.sk.autotranslate',
    version: '1.3.0',
    name: 'SK Auto-Prekladač Titulkov',
    description: 'Rýchly automatický preklad titulkov do slovenčiny',
    resources: ['subtitles'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: []
};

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

        const enSubs = allSubs
            .filter(s => s.lang === 'eng' || s.lang === 'en')
            .slice(0, 3);

        const translatedList = enSubs.map((sub, index) => ({
            id: `sk-auto-${index}`,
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

        const SEPARATOR = ' \n@@@\n ';
        const batches = [];
        let currentBatch = [];
        let currentLength = 0;

        for (const text of textsToTranslate) {
            if (currentLength + text.length > 4200 && currentBatch.length > 0) {
                batches.push(currentBatch);
                currentBatch = [];
                currentLength = 0;
            }
            currentBatch.push(text);
            currentLength += text.length + SEPARATOR.length;
        }
        if (currentBatch.length > 0) batches.push(currentBatch);

        const translatedTexts = [];
        for (const batch of batches) {
            const joined = batch.join(SEPARATOR);
            const result = await translate(joined, { to: 'sk', autoCorrect: false });
            const splitBack = result.text.split(/\s*@@@\s*/);

            for (let i = 0; i < batch.length; i++) {
                const rawTranslated = splitBack[i] ? splitBack[i].trim() : batch[i];
                translatedTexts.push(formatTwoLines(rawTranslated));
            }
        }

        let finalSrt = '';
        for (let i = 0; i < metadata.length; i++) {
            finalSrt += `${metadata[i].index}\n${metadata[i].timecode}\n${translatedTexts[i]}\n\n`;
        }

        cache.set(sourceUrl, finalSrt);

        res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
        res.send(finalSrt);
    } catch (error) {
        console.error('Chyba pri preklade:', error.message);
        res.status(500).send('Preklad zlyhal.');
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Nuvio SK Translator v1.3 beží na porte ${PORT}`);
});
