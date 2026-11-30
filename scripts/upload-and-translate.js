require('dotenv').config();
const fs = require('fs');
const path = require('path');

const APS_BASE = 'https://developer.api.autodesk.com';
const CLIENT_ID = process.env.APS_CLIENT_ID;
const CLIENT_SECRET = process.env.APS_CLIENT_SECRET;
const BUCKET_KEY = (process.env.APS_BUCKET || '').toLowerCase();
const CHUNK_SIZE = 10 * 1024 * 1024; // 10 MB per chunk (safe for S3 multipart >= 5 MB)

async function getInternalToken() {
    const credentials = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
    const body = new URLSearchParams({
        grant_type: 'client_credentials',
        scope: 'bucket:create bucket:read data:read data:write'
    });

    const res = await fetch(`${APS_BASE}/authentication/v2/token`, {
        method: 'POST',
        headers: {
            Authorization: `Basic ${credentials}`,
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body
    });

    if (!res.ok) throw new Error(`Auth failed (${res.status}): ${await res.text()}`);
    const data = await res.json();
    return data.access_token;
}

async function ensureBucket(token) {
    console.log(`[1/4] Checking or creating persistent bucket: "${BUCKET_KEY}"...`);
    const res = await fetch(`${APS_BASE}/oss/v2/buckets`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'x-ads-region': 'US'
        },
        body: JSON.stringify({
            bucketKey: BUCKET_KEY,
            policyKey: 'persistent' // Keeps your thesis model permanently on Cloud
        })
    });

    if (res.status === 409) {
        console.log('      Bucket already exists. Continuing...');
        return;
    }
    if (!res.ok) {
        throw new Error(`Bucket creation failed (${res.status}): ${await res.text()}`);
    }
    console.log('      Bucket created successfully.');
}

async function uploadLargeFileDirectToS3(token, filePath, objectKey) {
    const stats = fs.statSync(filePath);
    const fileSize = stats.size;
    const totalParts = Math.ceil(fileSize / CHUNK_SIZE);
    const sizeMb = (fileSize / (1024 * 1024)).toFixed(2);

    console.log(`[2/4] Uploading "${objectKey}" (${sizeMb} MB) in ${totalParts} chunks via S3 Signed URLs...`);

    // Step 2a: Request signed S3 upload URLs for all chunks
    const signUrl = `${APS_BASE}/oss/v2/buckets/${BUCKET_KEY}/objects/${encodeURIComponent(objectKey)}/signeds3upload?parts=${totalParts}&firstPart=1`;
    const signRes = await fetch(signUrl, {
        headers: { Authorization: `Bearer ${token}` }
    });
    if (!signRes.ok) throw new Error(`Failed to get S3 signed URLs (${signRes.status}): ${await signRes.text()}`);

    const { uploadKey, urls } = await signRes.json();

    // Step 2b: Stream and PUT each 10 MB chunk directly to AWS S3
    const fd = fs.openSync(filePath, 'r');
    try {
        for (let i = 0; i < totalParts; i++) {
            const start = i * CHUNK_SIZE;
            const bytesToRead = Math.min(CHUNK_SIZE, fileSize - start);
            const buffer = Buffer.alloc(bytesToRead);
            fs.readSync(fd, buffer, 0, bytesToRead, start);

            const pct = (((i + 1) / totalParts) * 100).toFixed(0);
            process.stdout.write(`      Uploading chunk ${i + 1}/${totalParts} (${pct}%)... `);

            const putRes = await fetch(urls[i], {
                method: 'PUT',
                headers: { 'Content-Length': bytesToRead.toString() },
                body: buffer
            });

            if (!putRes.ok) {
                throw new Error(`Chunk ${i + 1} upload failed (${putRes.status}): ${await putRes.text()}`);
            }
            console.log('OK');
        }
    } finally {
        fs.closeSync(fd);
    }

    // Step 2c: Finalize the multipart upload on APS OSS
    console.log('      Finalizing upload on APS OSS...');
    const completeUrl = `${APS_BASE}/oss/v2/buckets/${BUCKET_KEY}/objects/${encodeURIComponent(objectKey)}/signeds3upload`;
    const completeRes = await fetch(completeUrl, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ uploadKey })
    });

    if (!completeRes.ok) {
        throw new Error(`Upload finalization failed (${completeRes.status}): ${await completeRes.text()}`);
    }

    const completed = await completeRes.json();
    const urn = Buffer.from(completed.objectId)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

    console.log(`      Upload complete! Encoded URN:\n      ${urn}`);
    return urn;
}

async function startSvf2Translation(token, urn) {
    console.log('[3/4] Starting Model Derivative translation to SVF2 (2D & 3D views)...');
    const res = await fetch(`${APS_BASE}/modelderivative/v2/designdata/job`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'x-ads-force': 'true'
        },
        body: JSON.stringify({
            input: { urn },
            output: {
                formats: [
                    {
                        type: 'svf2',
                        views: ['2d', '3d'],
                        advanced: {
                            generateMasterViews: true
                        }
                    }
                ]
            }
        })
    });

    if (!res.ok) throw new Error(`Translation job failed (${res.status}): ${await res.text()}`);
    const job = await res.json();
    console.log(`      Translation job submitted: ${job.result}`);
}

async function waitForTranslation(token, urn) {
    console.log('[4/4] Monitoring Cloud translation progress (typically 3-10 minutes for ~100 MB RVT)...');
    while (true) {
        const res = await fetch(`${APS_BASE}/modelderivative/v2/designdata/${urn}/manifest`, {
            headers: { Authorization: `Bearer ${token}` }
        });

        if (!res.ok) throw new Error(`Manifest check failed (${res.status}): ${await res.text()}`);
        const manifest = await res.json();

        const status = manifest.status;
        const progress = manifest.progress || '0%';
        console.log(`      [${new Date().toLocaleTimeString()}] Status: ${status} | Progress: ${progress}`);

        if (status === 'success') {
            console.log('\n===============================================================');
            console.log('SUCCESS! Your Brilliant Tree Revit model is ready on APS Cloud.');
            console.log('Copy this line into your .env file:');
            console.log(`APS_MODEL_URN=${urn}`);
            console.log('===============================================================\n');

            // Inspect translated 2D & 3D viewables
            await listViewables(token, urn);
            return;
        }

        if (status === 'failed' || status === 'timeout') {
            throw new Error(`Translation failed:\n${JSON.stringify(manifest, null, 2)}`);
        }

        await new Promise(r => setTimeout(r, 15000)); // Poll every 15 seconds
    }
}

async function listViewables(token, urn) {
    const res = await fetch(`${APS_BASE}/modelderivative/v2/designdata/${urn}/metadata`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) return;
    const meta = await res.json();
    const views = meta?.data?.metadata || [];
    console.log(`Verified ${views.length} translated 2D/3D viewables in Cloud manifest:`);
    views.slice(0, 20).forEach(v => console.log(`  - [${v.role}] ${v.name}`));
    if (views.length > 20) console.log(`  ... and ${views.length - 20} more views/sheets.`);
}

async function main() {
    const rvtPath = process.argv[2];
    if (!rvtPath || !fs.existsSync(rvtPath)) {
        console.error('Usage: node scripts/upload-and-translate.js "<FULL_PATH_TO_YOUR_FILE.rvt>"');
        process.exit(1);
    }
    if (!CLIENT_ID || !CLIENT_SECRET || !BUCKET_KEY) {
        console.error('Error: Please fill APS_CLIENT_ID, APS_CLIENT_SECRET, and APS_BUCKET in .env first.');
        process.exit(1);
    }

    const objectKey = path.basename(rvtPath).replace(/\s+/g, '_');
    const token = await getInternalToken();
    await ensureBucket(token);
    const urn = await uploadLargeFileDirectToS3(token, rvtPath, objectKey);
    await startSvf2Translation(token, urn);
    await waitForTranslation(token, urn);
}

main().catch(err => {
    console.error('\n[ERROR]', err.message);
    process.exit(1);
});