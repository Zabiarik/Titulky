const express = require('express');
const cors = require('cors');
const axios = require('axios');
const translate = require('google-translate-api-x');

const app = express();
app.use(cors());

// 1. Ochrana proti pádu servera pri neočakávanej chybe
process.on('uncaughtException', (err) => console.error('Nezachytaná chyba:', err));
process.on('unhandledRejection', (err) => console.error('Nezachytaný promise:', err));

// 2. Pamäťová cache s limitom 15 filmov (aby nedošla RAM na Renderi)
const cache = new Map();
const MAX_CACHE_ITEMS = 15;

function saveToCache(key, value) {
    if (cache.size >= MAX_CACHE_ITEMS) {
        const oldestKey = cache.keys().next().value;
        cache.delete(oldestKey);
    }
    cache.set(key, value);
}

// 3. Profesionálne zalomenie dlhších titulkov na 2 vyvážené riadky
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

const manifest = {
    id: 'org.nuvio.sk.autotranslate',
    version: '1.5.0',
    name: 'SK Auto-Prekladač Titulkov',
    description: 'Rýchly automatický preklad titulkov do slovenčiny zo všetkých jazykov',
    resources: ['subtitles'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: []
};

// Hlavná stránka servera (pre prehliadač a UptimeRobot)
app.get('/', (req, res) => {
    res.send(`Nuvio SK Translator v1.5.0 beží OK. V pamäti uložených filmov: ${cache.size}/${MAX_CACHE_ITEMS}`);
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

        // Prioritne EN, ak nie sú, vezme akékoľvek dostupné (okrem SK/CZ)
        let selectedSubs = allSubs.filter(s => s.lang === 'eng' || s.lang === 'en');
        if (selectedSubs.length === 0) {
            selectedSubs = allSubs.filter(s => !['slk', 'sk', 'cze', 'cs'].includes(s.lang));
        }

        const topSubs = selectedSubs.slice(0, 3);

        const translatedList = topSubs.map((sub, index) => ({
            id: `sk-auto-${index}-${sub.lang || 'orig'}`,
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
    console.log(`Nuvio SK Translator v1.5.0 beží na porte ${PORT}`);
});
