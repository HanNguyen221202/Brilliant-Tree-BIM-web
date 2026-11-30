require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const APS_BASE = 'https://developer.api.autodesk.com';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Cache read-only Viewer token in memory so we don't hit APS Auth on every request
let cachedToken = null;
let tokenExpiresAt = 0;

async function getPublicViewerToken() {
    const now = Date.now();
    if (cachedToken && now < tokenExpiresAt - 60000) {
        return {
            access_token: cachedToken,
            expires_in: Math.floor((tokenExpiresAt - now) / 1000)
        };
    }

    const credentials = Buffer.from(
        `${process.env.APS_CLIENT_ID}:${process.env.APS_CLIENT_SECRET}`
    ).toString('base64');

    const body = new URLSearchParams({
        grant_type: 'client_credentials',
        scope: 'viewables:read'
    });

    const res = await fetch(`${APS_BASE}/authentication/v2/token`, {
        method: 'POST',
        headers: {
            Authorization: `Basic ${credentials}`,
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body
    });

    if (!res.ok) {
        throw new Error(`APS Auth failed (${res.status}): ${await res.text()}`);
    }

    const data = await res.json();
    cachedToken = data.access_token;
    tokenExpiresAt = now + data.expires_in * 1000;

    return {
        access_token: data.access_token,
        expires_in: data.expires_in
    };
}

// 1. Public read-only token endpoint for APS Viewer
app.get('/api/auth/token', async (req, res) => {
    try {
        const token = await getPublicViewerToken();
        res.json(token);
    } catch (err) {
        console.error('[Token Error]', err.message);
        res.status(500).json({ error: 'Failed to obtain APS Viewer token' });
    }
});

// 2. Project configuration & Cloud URN
app.get('/api/config', (req, res) => {
    if (!process.env.APS_MODEL_URN) {
        return res.status(500).json({ error: 'APS_MODEL_URN is not configured in .env' });
    }
    res.json({
        projectName: 'Brilliant Tree Hotel',
        urn: process.env.APS_MODEL_URN
    });
});

// 3. Unified BIM data exported from Revit API Tab 4 (BOQ + Rebar Verification + Heatmap)
app.get('/api/data', (req, res) => {
    const dataPath = path.join(__dirname, 'data', 'project_data.json');
    if (!fs.existsSync(dataPath)) {
        return res.status(404).json({ error: 'project_data.json not found in /data folder' });
    }
    res.sendFile(dataPath);
});

// 4. Downloadable BOQ CSV report
app.get('/api/download/boq', (req, res) => {
    const csvPath = path.join(__dirname, 'data', 'boq_report.csv');
    if (!fs.existsSync(csvPath)) {
        return res.status(404).json({ error: 'boq_report.csv not found in /data folder' });
    }
    res.download(csvPath, 'BrilliantTree_BOQ_Report.csv');
});

app.listen(PORT, () => {
    console.log(`Brilliant Tree APS Backend running at http://localhost:${PORT}`);
    console.log(`- Viewer Token API : http://localhost:${PORT}/api/auth/token`);
    console.log(`- Model Config API : http://localhost:${PORT}/api/config`);
    console.log(`- BIM Data API     : http://localhost:${PORT}/api/data`);
});