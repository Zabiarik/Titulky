const express = require('express');
const cors = require('cors');
const axios = require('axios');
const translate = require('google-translate-api-x');

const app = express();
app.use(cors());

const cache = new Map();

const manifest = {
    id: 'org.nuvio.sk.autotranslate',
    version: '1.1.0',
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

        const koSubs = allSubs
            .filter(s => s.lang === 'kor' || s.lang === 'ko')
            .slice(0, 2);

        const translatedList = [
            ...enSubs.map((sub, index) => ({
                id: `sk-auto-en-${index}`,
                lang: 'slk',
                url: `${baseUrl}/translate.srt?source=${encodeURIComponent(sub.url)}`
            })),
            ...koSubs.map((sub, index) => ({
                id: `sk-auto-ko-${index}`,
                lang: 'slk',
                url: `${baseUrl}/translate.srt?source=${encodeURIComponent(sub.url)}`
            }))
        ];
        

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
        console.log('Sťahujem zdrojové titulky:', sourceUrl);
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
                // Odstránime HTML tagy ako <i> aby nerozbili preklad a spojíme riadky v bloku
                const cleanText = lines.slice(2).join(' ').replace(/<[^>]*>/g, '');
                textsToTranslate.push(cleanText);
            }
        }

        // Spojíme texty do veľkých balíkov (max 4500 znakov na 1 požiadavku)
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

        console.log(`Prekladám ${textsToTranslate.length} riadkov v ${batches.length} dávkach...`);

        const translatedTexts = [];
        for (const batch of batches) {
            const joined = batch.join(SEPARATOR);
            const result = await translate(joined, { to: 'sk', autoCorrect: false });
            const splitBack = result.text.split(/\s*@@@\s*/);

            for (let i = 0; i < batch.length; i++) {
                translatedTexts.push(splitBack[i] ? splitBack[i].trim() : batch[i]);
            }
        }

        let finalSrt = '';
        for (let i = 0; i < metadata.length; i++) {
            finalSrt += `${metadata[i].index}\n${metadata[i].timecode}\n${translatedTexts[i]}\n\n`;
        }

        cache.set(sourceUrl, finalSrt);
        console.log('Preklad hotový a uložený do cache!');

        res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
        res.send(finalSrt);
    } catch (error) {
        console.error('Chyba pri preklade:', error.message);
        res.status(500).send('Preklad zlyhal.');
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Nuvio SK Translator v1.1 beží na porte ${PORT}`);
});
