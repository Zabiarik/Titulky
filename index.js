const express = require('express');
const cors = require('cors');
const axios = require('axios');
const translate = require('google-translate-api-x');

const app = express();
app.use(cors());

// Jednoduchá pamäťová cache, aby sa ten istý film neprekladal 2x
const cache = new Map();

// 1. Manifest doplnku (toto číta Nuvio pri inštalácii)
const manifest = {
    id: 'org.nuvio.sk.autotranslate',
    version: '1.0.0',
    name: 'SK Auto-Prekladač Titulkov',
    description: 'Automaticky sťahuje EN titulky a prekladá ich do slovenčiny',
    resources: ['subtitles'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: []
};

app.get('/manifest.json', (req, res) => {
    res.json(manifest);
});

// 2. Nuvio sa pýta: "Máš pre tento film titulky?"
app.get('/subtitles/:type/:id/:extra?.json', async (req, res) => {
    const { type, id } = req.params;
    const baseUrl = `${req.protocol}://${req.get('host')}`;

    try {
        // Získame zoznam dostupných EN titulkov z verejného OpenSubtitles API
        const osUrl = `https://opensubtitles-v3.strem.io/subtitles/${type}/${id}.json`;
        const response = await axios.get(osUrl, { timeout: 5000 });
        const allSubs = response.data.subtitles || [];

        // Vyfiltrujeme len anglické titulky (max 3 najlepšie verzie)
        const enSubs = allSubs
            .filter(s => s.lang === 'eng' || s.lang === 'en')
            .slice(0, 3);

        const translatedList = enSubs.map((sub, index) => ({
            id: `sk-auto-${index}-${Date.now()}`,
            lang: 'slk', // Kód pre slovenčinu v Nuvio/Stremio
            url: `${baseUrl}/translate.srt?source=${encodeURIComponent(sub.url)}`
        }));

        res.json({ subtitles: translatedList });
    } catch (error) {
        console.error('Chyba pri hľadaní titulkov:', error.message);
        res.json({ subtitles: [] });
    }
});

// 3. Samotný preklad titulkov pri spustení videa
app.get('/translate.srt', async (req, res) => {
    const sourceUrl = req.query.source;
    if (!sourceUrl) return res.status(400).send('Chýba URL titulkov');

    // Ak už titulky máme v pamäti, vrátime ich okamžite
    if (cache.has(sourceUrl)) {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.send(cache.get(sourceUrl));
    }

    try {
        const srtResponse = await axios.get(sourceUrl, { timeout: 8000 });
        const rawSrt = srtResponse.data;

        // Rozdelíme SRT na jednotlivé bloky (číslo, čas, text)
        const blocks = rawSrt.trim().split(/\r?\n\r?\n/);
        const textsToTranslate = [];
        const metadata = [];

        for (const block of blocks) {
            const lines = block.split(/\r?\n/);
            if (lines.length >= 3) {
                const index = lines[0];
                const timecode = lines[1];
                const text = lines.slice(2).join('\n');
                metadata.push({ index, timecode });
                textsToTranslate.push(text);
            }
        }

        // Prekladáme po dávkach (chunkoch po 40 riadkov), aby sme nepreťažili API
        const chunkSize = 40;
        const translatedTexts = [];

        for (let i = 0; i < textsToTranslate.length; i += chunkSize) {
            const chunk = textsToTranslate.slice(i, i + chunkSize);
            const results = await translate(chunk, { to: 'sk', autoCorrect: false });
            results.forEach(r => translatedTexts.push(r.text));
        }

        // Poskladáme späť platný .srt súbor
        let finalSrt = '';
        for (let i = 0; i < metadata.length; i++) {
            finalSrt += `${metadata[i].index}\n${metadata[i].timecode}\n${translatedTexts[i]}\n\n`;
        }

        // Uložíme do cache
        cache.set(sourceUrl, finalSrt);

        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.send(finalSrt);
    } catch (error) {
        console.error('Chyba pri preklade:', error.message);
        res.status(500).send('Preklad zlyhal.');
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Nuvio SK Translator beží na porte ${PORT}`);
});
