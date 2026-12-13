const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE_DIR = path.join(__dirname, '../');
const OUTPUT_FILE = path.join(__dirname, '../versions.json');
const TOPICS = ['nf-set-theory', 'computation-metalogic', 'material-logics-i', 'material-logics-ii'];

// Helper to generate a 32-character hex hash (truncated SHA-256)
function generateHash(content) {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex').substring(0, 32);
}

function extractProblems(content) {
    const problems = {};

    // 1. NF Set Theory style: **Problem X.Y: Title** ... <textarea id="...">
    const nfProblemRegex = /\*\*(Problem [^*]+)\*\*[\s\S]*?<textarea id="([^"]+)"/g;
    let match;
    while ((match = nfProblemRegex.exec(content)) !== null) {
        const problemTitle = match[1].trim();
        const problemId = match[2].trim();
        const problemBlock = match[0].trim();
        problems[problemId] = {
            title: problemTitle,
            hash: generateHash(problemBlock)
        };
    }

    // 2. Computational Metalogic style: <syntax-sandbox problem-id="..." ...>
    const sandboxRegex = /<syntax-sandbox\b([^>]*)>/g;
    while ((match = sandboxRegex.exec(content)) !== null) {
        const attrs = match[1];
        const idMatch = attrs.match(/\bproblem-id=["']([^"']+)["']/);
        if (!idMatch) continue;

        const problemId = idMatch[1].trim();
        const titleMatch = attrs.match(/\btitle=["']([^"']+)["']/);
        const problemTitle = titleMatch ? titleMatch[1].trim() : problemId;
        problems[problemId] = {
            title: problemTitle,
            hash: generateHash(match[0].trim())
        };
    }

    // 3. Material Logics I/II style: ### Exercise X.Y or ### Final Project: ... <textarea id="...">
    const exerciseRegex = /^###\s+((?:Exercise|Final Project)[^\n]*)\n[\s\S]*?<textarea id="([^"]+)"/gm;
    while ((match = exerciseRegex.exec(content)) !== null) {
        const problemTitle = match[1].trim();
        const problemId = match[2].trim();
        if (!problems[problemId]) {
            problems[problemId] = {
                title: problemTitle,
                hash: generateHash(match[0].trim())
            };
        }
    }

    return problems;
}

function processDirectory() {
    const versions = {
        documents: {}
    };

    let existing = null;
    if (fs.existsSync(OUTPUT_FILE)) {
        try {
            existing = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf8'));
        } catch (e) {}
    }

    TOPICS.forEach(topic => {
        const topicDir = path.join(BASE_DIR, topic);
        if (!fs.existsSync(topicDir)) return;

        const files = fs.readdirSync(topicDir).sort();
        const qmdFiles = files.filter(f => f.endsWith('.qmd'));

        qmdFiles.forEach(file => {
            const filePath = path.join(topicDir, file);
            const content = fs.readFileSync(filePath, 'utf8');
            const docKey = `${topic}/${file}`;

            const docHash = generateHash(content);

            let historicalHashes = [];
            if (existing && existing.documents && existing.documents[docKey]) {
                historicalHashes = existing.documents[docKey].historical_hashes || [];
                const oldHash = existing.documents[docKey].document_hash;
                if (oldHash && oldHash !== docHash) {
                    if (!historicalHashes.includes(oldHash)) {
                        historicalHashes.push(oldHash);
                    }
                }
            }

            versions.documents[docKey] = {
                document_hash: docHash,
                historical_hashes: historicalHashes,
                problems: extractProblems(content)
            };
        });
    });

    versions.generated_at = new Date().toISOString();

    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(versions, null, 2));
    console.log(`[Version Sync] Successfully generated file-level versions.json for all topics`);
}

processDirectory();
