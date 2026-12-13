/**
 * github-sync.js
 *
 * Handles GitHub App OAuth Web Flow, automatic repository discovery,
 * syncing JSON/Markdown data to a student's personal repo, and managing version archives.
 */
(() => {
    if (window.tlStudySync) {
        return;
    }

    const SYNC_CONFIG = {
        clientId: 'Iv23ctRcgkpuHH9jkEQc',
        appSlug: 'thinghood-limited-study',
        tokenRelayUrl: 'https://tl-study-relay.merciace.workers.dev',
        tokenKey: 'tl_study_github_token',
        repoKey: 'tl_study_github_repo',
        ownerKey: 'tl_study_github_owner'
    };

    const STUDENT_README = `# Thinghood Limited Curriculum\n\nWelcome to your personal study repository.\n\nThis directory is automatically managed by the Thinghood Limited study application. It contains two primary files generated from your problem sets for each curriculum topic:\n\n1. **\`Solutions.md\`**: A human-readable Markdown file containing your written solutions to the problem sets.\n2. **\`data.json\`**: A machine-readable state file to reload your answers.\n`;

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function utf8ToBase64(str) {
        const bytes = new TextEncoder().encode(str);
        let binary = '';
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        return btoa(binary);
    }

    function base64ToUtf8(b64) {
        const binary = atob(String(b64 || '').replace(/\s+/g, ''));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return new TextDecoder().decode(bytes);
    }

    class GitHubSync {
        constructor() {
            this.token = localStorage.getItem(SYNC_CONFIG.tokenKey);
            this.owner = localStorage.getItem(SYNC_CONFIG.ownerKey);
            this.repo = localStorage.getItem(SYNC_CONFIG.repoKey);
            this.data = {};
            this.curriculumVersions = null;
            this.fileSha = null;
            this.mdFileSha = null;
            this.readmeFileSha = null;
        }

        isAuthenticated() {
            return !!this.token;
        }

        isFullyConfigured() {
            return this.isAuthenticated() && !!this.repo && !!this.owner;
        }

        isModerationPage() {
            return window.location.pathname.startsWith('/moderation');
        }

        emitAuthChange() {
            window.dispatchEvent(new CustomEvent('tl-study-auth-changed', {
                detail: {
                    authenticated: this.isAuthenticated(),
                    configured: this.isFullyConfigured()
                }
            }));
        }

        clearAuthState() {
            localStorage.removeItem(SYNC_CONFIG.tokenKey);
            localStorage.removeItem(SYNC_CONFIG.ownerKey);
            localStorage.removeItem(SYNC_CONFIG.repoKey);
            this.token = null;
            this.owner = null;
            this.repo = null;
            this.fileSha = null;
            this.mdFileSha = null;
            this.readmeFileSha = null;
            this.renderAuthUI();
        }

        handleUnauthorized(preserveSandboxBackup = true) {
            if (preserveSandboxBackup && Object.keys(this.data).length > 0) {
                try {
                    localStorage.setItem('tl_study_sandbox_data', JSON.stringify(this.data));
                } catch (e) {}
            }
            this.clearAuthState();
        }

        getCurrentTopic() {
            const pathSegments = window.location.pathname.split('/').filter(Boolean);

            // Archive page: /archive/<topic>/<basename>_<hash>.html
            if (pathSegments[0] === 'archive' && pathSegments.length > 2) {
                return pathSegments[1];
            }

            return pathSegments[0] || 'unknown-topic';
        }

        getCurrentBasename() {
            const pathSegments = window.location.pathname.split('/').filter(Boolean);
            let filename = pathSegments[pathSegments.length - 1] || 'index.html';

            const archiveMatch = filename.match(/^(.*)_([a-f0-9]{32})\.html$/);
            if (archiveMatch) {
                return archiveMatch[1];
            }
            return filename.replace('.html', '');
        }

        getArchiveHash() {
            const pathSegments = window.location.pathname.split('/').filter(Boolean);
            let filename = pathSegments[pathSegments.length - 1] || 'index.html';
            const archiveMatch = filename.match(/^(.*)_([a-f0-9]{32})\.html$/);
            return archiveMatch ? archiveMatch[2] : null;
        }

        startAuthFlow() {
            const state = typeof crypto !== 'undefined' && crypto.randomUUID
                ? crypto.randomUUID()
                : Math.random().toString(36).substring(2);
            sessionStorage.setItem('oauth_state', state);
            sessionStorage.setItem('auth_return_url', window.location.href);
            const authUrl = `https://github.com/login/oauth/authorize?client_id=${SYNC_CONFIG.clientId}&state=${state}`;
            window.location.href = authUrl;
        }

        redirectToAppInstallation() {
            if (!sessionStorage.getItem('auth_return_url')) {
                sessionStorage.setItem('auth_return_url', window.location.href);
            }
            const installUrl = `https://github.com/apps/${SYNC_CONFIG.appSlug}/installations/new`;
            window.location.href = installUrl;
        }

        redirectToReturnUrlIfPresent() {
            const returnUrl = sessionStorage.getItem('auth_return_url');
            if (returnUrl) {
                sessionStorage.removeItem('auth_return_url');
                if (returnUrl !== window.location.href && returnUrl.startsWith(window.location.origin)) {
                    window.location.href = returnUrl;
                    return true;
                }
            }
            return false;
        }

        async handleOAuthCallback() {
            const urlParams = new URLSearchParams(window.location.search);
            const code = urlParams.get('code');
            const state = urlParams.get('state');

            if (code) {
                const savedState = sessionStorage.getItem('oauth_state');
                sessionStorage.removeItem('oauth_state');
                if (savedState && state && state !== savedState) {
                    console.error("OAuth state mismatch. Possible CSRF attack.");
                    alert("Security check failed during login. Please try again.");
                    return;
                }

                window.history.replaceState({}, document.title, window.location.pathname);
                try {
                    const res = await fetch(SYNC_CONFIG.tokenRelayUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ action: 'oauth', code: code })
                    });

                    if (res.status === 200) {
                        const data = await res.json();
                        if (data.access_token) {
                            this.token = data.access_token;
                            localStorage.setItem(SYNC_CONFIG.tokenKey, this.token);
                            console.log("Successfully authenticated with GitHub.");
                            await this.discoverRepository();

                            if (this.isFullyConfigured() || this.isModerationPage()) {
                                this.redirectToReturnUrlIfPresent();
                            }
                        } else if (data.error) {
                            console.error("Token exchange failed:", data.error_description || data.error);
                            alert(`GitHub authentication error: ${data.error_description || data.error}`);
                        }
                    } else {
                        console.error("Server relay returned non-200 status:", res.status);
                    }
                } catch (err) {
                    console.error("Error during token exchange:", err);
                }
            }
        }

        async discoverRepository() {
            if (!this.token) return;
            try {
                const headers = {
                    'Authorization': `Bearer ${this.token}`,
                    'Accept': 'application/vnd.github.v3+json'
                };

                const instRes = await fetch('https://api.github.com/user/installations', { headers });
                if (instRes.status === 401) {
                    this.handleUnauthorized(false);
                    return;
                }
                if (instRes.status !== 200) throw new Error(`Failed to fetch installations (status ${instRes.status})`);

                const instData = await instRes.json();
                if (instData.total_count === 0 || !instData.installations || instData.installations.length === 0) {
                    if (this.isModerationPage()) {
                        this.renderAuthUI();
                        return;
                    }
                    console.log("No GitHub App installations found. Redirecting to install app on a dedicated repository...");
                    this.redirectToAppInstallation();
                    return;
                }

                const installationId = instData.installations[0].id;
                const repoRes = await fetch(`https://api.github.com/user/installations/${installationId}/repositories`, { headers });
                if (repoRes.status === 401) {
                    this.handleUnauthorized(false);
                    return;
                }
                if (repoRes.status !== 200) throw new Error(`Failed to fetch repositories (status ${repoRes.status})`);

                const repoData = await repoRes.json();
                if (repoData.total_count === 0 || !repoData.repositories || repoData.repositories.length === 0) {
                    if (this.isModerationPage()) {
                        this.renderAuthUI();
                        return;
                    }
                    alert("The GitHub App is installed, but no repository was granted access. Please select or create a repository in GitHub App settings.");
                    window.location.href = `https://github.com/settings/installations/${installationId}`;
                    return;
                }

                let repo;
                if (repoData.repositories.length === 1) {
                    repo = repoData.repositories[0];
                } else {
                    const names = repoData.repositories.map(r => r.full_name).join("\n");
                    const chosen = prompt(`Multiple repositories found. Enter the name of the repository to use for course notes:\n\n${names}`, repoData.repositories[0].full_name);
                    repo = repoData.repositories.find(r => r.full_name === chosen || r.name === chosen) || repoData.repositories[0];
                }

                this.owner = repo.owner.login;
                this.repo = repo.name;

                localStorage.setItem(SYNC_CONFIG.ownerKey, this.owner);
                localStorage.setItem(SYNC_CONFIG.repoKey, this.repo);

                this.renderAuthUI();
                await this.loadData();

            } catch (error) {
                console.error("Error discovering repository:", error);
                this.renderAuthUI();
            }
        }

        renderAuthUI() {
            const containers = document.querySelectorAll('#tl-study-auth-container, .tl-study-auth-container');
            if (containers.length > 0) {
                let html = '';
                if (this.isFullyConfigured()) {
                    const safeRepo = `${escapeHtml(this.owner)}/${escapeHtml(this.repo)}`;
                    html = `
                        <div class="callout callout-style-default callout-note callout-titled my-3">
                          <div class="callout-header d-flex align-items-center">
                            <div class="callout-icon-container"><i class="callout-icon"></i></div>
                            <div class="callout-title-container flex-fill">GitHub Sync Active</div>
                          </div>
                          <div class="callout-body-container callout-body">
                            <p class="mb-2">Your answers and problem sets are synced to your repository: <strong><code>${safeRepo}</code></strong>.</p>
                            <div class="d-flex flex-wrap gap-2 mt-3">
                              <button class="btn btn-outline-primary btn-sm" onclick="window.tlStudySync.loadData()">Sync & Reload</button>
                              <button class="btn btn-outline-secondary btn-sm" onclick="window.tlStudySync.changeRepository()">Change Repository</button>
                              <button class="btn btn-outline-danger btn-sm" onclick="window.tlStudySync.disconnect()">Disconnect</button>
                            </div>
                          </div>
                        </div>
                    `;
                } else if (this.isAuthenticated()) {
                    html = `
                        <div class="callout callout-style-default callout-warning callout-titled my-3">
                          <div class="callout-header d-flex align-items-center">
                            <div class="callout-icon-container"><i class="callout-icon"></i></div>
                            <div class="callout-title-container flex-fill">GitHub Account Connected – Repository Required</div>
                          </div>
                          <div class="callout-body-container callout-body">
                            <p class="mb-2">You are authenticated with GitHub, but have not selected a dedicated repository for this course yet.</p>
                            <div class="d-flex flex-wrap gap-2 mt-3">
                              <button class="btn btn-primary btn-sm" onclick="window.tlStudySync.redirectToAppInstallation()">Select / Install Repository</button>
                              <button class="btn btn-outline-secondary btn-sm" onclick="window.tlStudySync.discoverRepository()">Check Connection</button>
                              <button class="btn btn-outline-danger btn-sm" onclick="window.tlStudySync.disconnect()">Disconnect</button>
                            </div>
                          </div>
                        </div>
                    `;
                } else {
                    html = `
                        <div class="callout callout-style-default callout-important callout-titled my-3">
                          <div class="callout-header d-flex align-items-center">
                            <div class="callout-icon-container"><i class="callout-icon"></i></div>
                            <div class="callout-title-container flex-fill">Authentication Required</div>
                          </div>
                          <div class="callout-body-container callout-body">
                            <p>To securely save your progress, this curriculum uses a dedicated GitHub App. It restricts access <strong>only</strong> to the specific repository you select during installation.</p>
                            <ol>
                              <li>Click the button below to authenticate.</li>
                              <li>If this is your first time, you will be prompted to install the App. <strong>Select a brand new, empty, private repository</strong> dedicated to this course.</li>
                              <li>The app will automatically sync your solutions back to this single, isolated repository.</li>
                            </ol>
                            <button class="btn btn-primary mt-2" onclick="window.tlStudySync.startAuthFlow()">Install & Authenticate</button>
                          </div>
                        </div>
                    `;
                }

                containers.forEach(container => {
                    container.innerHTML = html;
                });
            }

            this.emitAuthChange();
        }

        changeRepository() {
            this.redirectToAppInstallation();
        }

        disconnect() {
            if (!confirm("Are you sure you want to disconnect your GitHub repository from this browser?")) return;
            this.clearAuthState();
            alert("Disconnected from GitHub. Answers will now be saved locally in sandbox mode.");
        }

        async loadData(skipRebuildSwitcher = false) {
            this.renderAuthUI();
            try {
                const versionRes = await fetch('/versions.json');
                if (versionRes.ok) {
                    this.curriculumVersions = await versionRes.json();
                }
            } catch (e) {
                console.error("Failed to load versions.json", e);
            }

            const archiveHash = this.getArchiveHash();
            const basename = this.getCurrentBasename();
            const topic = this.getCurrentTopic();

            if (!this.isFullyConfigured()) {
                const sandboxData = localStorage.getItem('tl_study_sandbox_data');
                if (sandboxData) {
                    try {
                        this.data = JSON.parse(sandboxData);
                        this.populateFields();
                        this.checkVersionDrift();
                    } catch (e) {
                        console.error("Failed to parse local sandbox data:", e);
                    }
                }
                if (archiveHash) {
                    this.disableFields();
                }
                if (!skipRebuildSwitcher) {
                    this.buildVersionSwitcher();
                }
                return;
            }

            const headers = {
                'Authorization': `Bearer ${this.token}`,
                'Accept': 'application/vnd.github.v3+json'
            };

            let jsonPath = `${topic}/data.json`;
            if (archiveHash) {
                jsonPath = `${topic}/archive/${basename}/${archiveHash}/data.json`;
                console.log(`Running in Archive Mode for ${topic}/${basename} (hash: ${archiveHash})`);
            }

            const jsonUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${jsonPath}`;
            try {
                const jsonRes = await fetch(jsonUrl, { headers });
                if (jsonRes.status === 401) {
                    this.handleUnauthorized(false);
                    alert("Your GitHub session has expired. Please re-authenticate to sync with your repository.");
                    if (archiveHash) this.disableFields();
                    if (!skipRebuildSwitcher) this.buildVersionSwitcher();
                    return;
                }
                if (jsonRes.status === 200) {
                    const fileData = await jsonRes.json();
                    this.fileSha = fileData.sha;
                    this.data = JSON.parse(base64ToUtf8(fileData.content));
                    this.populateFields();
                } else if (jsonRes.status === 404) {
                    this.fileSha = null;
                    this.data = {};
                } else {
                    console.error("Unexpected status loading JSON data:", jsonRes.status);
                }
            } catch (error) {
                console.error("Error loading JSON data:", error);
            }

            if (archiveHash) {
                this.disableFields();
            }

            const mdUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${topic}/Solutions.md`;
            try {
                const mdRes = await fetch(mdUrl, { headers });
                if (mdRes.status === 200) {
                    const mdData = await mdRes.json();
                    this.mdFileSha = mdData.sha;
                } else if (mdRes.status === 404) {
                    this.mdFileSha = null;
                }
            } catch (error) {}

            const readmeUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/contents/README.md`;
            try {
                const readmeRes = await fetch(readmeUrl, { headers });
                if (readmeRes.status === 200) {
                    const readmeData = await readmeRes.json();
                    this.readmeFileSha = readmeData.sha;
                } else if (readmeRes.status === 404) {
                    this.readmeFileSha = null;
                }
            } catch (error) {}

            this.checkVersionDrift();
            if (!skipRebuildSwitcher) {
                this.buildVersionSwitcher();
            }
        }

        checkVersionDrift() {
            const topic = this.getCurrentTopic();
            const basename = this.getCurrentBasename();
            const docKey = `${topic}/${basename}.qmd`;

            if (this.curriculumVersions && this.curriculumVersions.documents[docKey] && this.data._metadata && this.data._metadata.document_hashes) {
                const liveHash = this.curriculumVersions.documents[docKey].document_hash;
                const savedHash = this.data._metadata.document_hashes[docKey];

                if (savedHash && liveHash !== savedHash) {
                    this.showOutdatedWarning();
                }
            }
        }

        showOutdatedWarning() {
            if (document.getElementById('version-warning')) return;
            const target = document.querySelector('main') || document.body;
            const banner = document.createElement('div');
            banner.id = 'version-warning';
            banner.className = 'alert alert-warning mt-3';
            banner.innerHTML = `<strong>Topic Updated:</strong> This topic has been updated since your last save. You are viewing your answers for an older version.`;
            target.prepend(banner);
        }

        buildVersionSwitcher() {
            if (!this.curriculumVersions) return;

            const topic = this.getCurrentTopic();
            const basename = this.getCurrentBasename();
            const docKey = `${topic}/${basename}.qmd`;
            const docData = this.curriculumVersions.documents[docKey];

            if (!docData || (!docData.historical_hashes || docData.historical_hashes.length === 0)) {
                return;
            }

            let container = document.getElementById('version-switcher-container');
            if (!container) {
                container = document.createElement('div');
                container.id = 'version-switcher-container';
                container.className = 'alert alert-info mt-3 d-flex align-items-center justify-content-between';
                const target = document.querySelector('main') || document.body;
                target.prepend(container);
            }

            container.innerHTML = `<span><strong>Topic History:</strong> View previous versions of this page</span>`;

            const select = document.createElement('select');
            select.className = 'form-select w-auto';
            select.innerHTML = `<option value="latest">Latest Save (Live)</option>`;

            const archiveHash = this.getArchiveHash();

            docData.historical_hashes.forEach(hash => {
                const opt = document.createElement('option');
                opt.value = hash;
                opt.textContent = `Version: ${hash}`;
                if (archiveHash === hash) opt.selected = true;
                select.appendChild(opt);
            });

            select.addEventListener('change', (e) => this.loadArchivedVersion(e.target.value));
            container.appendChild(select);
        }

        loadArchivedVersion(hash) {
            const topic = this.getCurrentTopic();
            const basename = this.getCurrentBasename();

            if (hash === 'latest') {
                window.location.href = `/${topic}/${basename}.html`;
                return;
            }

            window.location.href = `/archive/${topic}/${basename}_${hash}.html`;
        }

        buildMarkdownContent(topic, data) {
            let markdownContent = `# ${topic} - My Solutions\n\n*These solutions were automatically synced from the TL Study platform.*\n\n---\n\n`;
            for (const [key, value] of Object.entries(data)) {
                if (key === '_metadata') continue;
                markdownContent += `### Problem ID: \`${key}\`\n${value}\n\n`;
            }
            return markdownContent;
        }

        async fetchRemoteJson(url, headers) {
            const res = await fetch(url, { headers });
            if (res.status === 401) {
                const err = new Error('GitHub session expired (401).');
                err.status = 401;
                throw err;
            }
            if (res.status === 200) {
                const fileData = await res.json();
                let parsed = {};
                try {
                    parsed = JSON.parse(base64ToUtf8(fileData.content));
                } catch (e) {}
                return { sha: fileData.sha, data: parsed };
            }
            return { sha: null, data: {} };
        }

        async putTopicJsonWithMerge(jsonUrl, headers, docKey, pageFields) {
            const buildPayload = (baseData) => {
                const merged = { ...baseData, ...pageFields };
                merged._metadata = {
                    ...(baseData._metadata || {}),
                    document_hashes: {
                        ...((baseData._metadata && baseData._metadata.document_hashes) || {})
                    },
                    last_saved: new Date().toISOString()
                };
                if (this.curriculumVersions && this.curriculumVersions.documents[docKey]) {
                    merged._metadata.document_hashes[docKey] = this.curriculumVersions.documents[docKey].document_hash;
                }
                return merged;
            };

            let payload = buildPayload(this.data);
            let putBody = {
                message: `Auto-sync JSON from TL Study (${docKey})`,
                content: utf8ToBase64(JSON.stringify(payload, null, 2))
            };
            if (this.fileSha) putBody.sha = this.fileSha;

            let res = await fetch(jsonUrl, { method: 'PUT', headers, body: JSON.stringify(putBody) });

            if (res.status === 409 || res.status === 422) {
                const remote = await this.fetchRemoteJson(jsonUrl, headers);
                payload = buildPayload(remote.data);
                putBody = {
                    message: `Auto-sync JSON from TL Study (${docKey})`,
                    content: utf8ToBase64(JSON.stringify(payload, null, 2))
                };
                if (remote.sha) putBody.sha = remote.sha;
                res = await fetch(jsonUrl, { method: 'PUT', headers, body: JSON.stringify(putBody) });
            }

            if (res.status === 401) {
                const err = new Error('GitHub session expired (401).');
                err.status = 401;
                throw err;
            }
            if (!res.ok) {
                const errText = await res.text();
                const err = new Error(`Failed to save JSON (${res.status}): ${errText}`);
                err.status = res.status;
                throw err;
            }

            const resData = await res.json();
            this.fileSha = resData.content.sha;
            this.data = payload;
            return putBody;
        }

        async putFileWithShaRetry(fileUrl, headers, message, contentStr, currentSha) {
            const body = {
                message,
                content: utf8ToBase64(contentStr)
            };
            if (currentSha) body.sha = currentSha;

            let res = await fetch(fileUrl, { method: 'PUT', headers, body: JSON.stringify(body) });
            if (res.status === 409 || res.status === 422) {
                const getRes = await fetch(fileUrl, { headers });
                if (getRes.status === 200) {
                    const existing = await getRes.json();
                    body.sha = existing.sha;
                    res = await fetch(fileUrl, { method: 'PUT', headers, body: JSON.stringify(body) });
                }
            }
            if (res.ok) {
                const resData = await res.json();
                return resData.content.sha;
            }
            console.warn(`Failed to sync ${fileUrl} (status ${res.status})`);
            return currentSha;
        }

        flashSaveButtons(success, labelText) {
            const saveBtns = document.querySelectorAll('button[onclick*="saveData"]');
            saveBtns.forEach(btn => {
                if (btn.dataset.flashing === 'true') return;
                btn.dataset.flashing = 'true';
                const originalHTML = btn.innerHTML;
                const originalClass = btn.className;

                btn.innerHTML = labelText;
                btn.classList.remove('btn-primary', 'btn-success', 'btn-danger');
                btn.classList.add(success ? 'btn-success' : 'btn-danger');

                setTimeout(() => {
                    btn.innerHTML = originalHTML;
                    btn.className = originalClass;
                    delete btn.dataset.flashing;
                }, 2200);
            });
        }

        async saveData() {
            const pageFields = this.collectFields();

            const topic = this.getCurrentTopic();
            const basename = this.getCurrentBasename();
            const docKey = `${topic}/${basename}.qmd`;

            if (!this.data._metadata) this.data._metadata = { document_hashes: {} };
            if (!this.data._metadata.document_hashes) this.data._metadata.document_hashes = {};

            this.data._metadata.last_saved = new Date().toISOString();
            if (this.curriculumVersions && this.curriculumVersions.documents[docKey]) {
                this.data._metadata.document_hashes[docKey] = this.curriculumVersions.documents[docKey].document_hash;
            }

            if (!this.isFullyConfigured()) {
                localStorage.setItem('tl_study_sandbox_data', JSON.stringify(this.data));
                alert("Saved locally to your browser (Sandbox Mode). Connect GitHub to sync across devices.");
                return;
            }

            const headers = {
                'Authorization': `Bearer ${this.token}`,
                'Accept': 'application/vnd.github.v3+json',
                'Content-Type': 'application/json'
            };

            const jsonUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${topic}/data.json`;
            let jsonBody;
            try {
                jsonBody = await this.putTopicJsonWithMerge(jsonUrl, headers, docKey, pageFields);
            } catch (error) {
                console.error("Error saving JSON to GitHub:", error);
                if (error.status === 401) {
                    this.handleUnauthorized(true);
                    this.flashSaveButtons(false, '✗ Session Expired');
                    alert("Your GitHub session has expired. Your answers have been backed up locally in your browser—please re-authenticate to sync to GitHub.");
                } else {
                    this.flashSaveButtons(false, '✗ Save Failed');
                    alert(`Failed to save answers to GitHub: ${error.message}`);
                }
                return;
            }

            const mdUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${topic}/Solutions.md`;
            const markdownContent = this.buildMarkdownContent(topic, this.data);
            try {
                this.mdFileSha = await this.putFileWithShaRetry(
                    mdUrl,
                    headers,
                    `Auto-sync Markdown for ${topic}`,
                    markdownContent,
                    this.mdFileSha
                );
            } catch (error) {
                console.warn("Error syncing Solutions.md:", error);
            }

            if (!this.readmeFileSha) {
                const readmeUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/contents/README.md`;
                try {
                    this.readmeFileSha = await this.putFileWithShaRetry(
                        readmeUrl,
                        headers,
                        "Initialize README",
                        STUDENT_README,
                        null
                    );
                } catch (error) {
                    console.warn("Error initializing README.md:", error);
                }
            }

            if (this.curriculumVersions && this.curriculumVersions.documents[docKey]) {
                const hash = this.curriculumVersions.documents[docKey].document_hash;
                const archiveJsonUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${topic}/archive/${basename}/${hash}/data.json`;
                try {
                    const getJsonRes = await fetch(archiveJsonUrl, { headers });
                    const archivePutBody = {
                        message: jsonBody.message,
                        content: jsonBody.content
                    };
                    if (getJsonRes.status === 200) {
                        const existing = await getJsonRes.json();
                        archivePutBody.sha = existing.sha;
                    }
                    const archivePutRes = await fetch(archiveJsonUrl, {
                        method: 'PUT',
                        headers,
                        body: JSON.stringify(archivePutBody)
                    });
                    if (!archivePutRes.ok) {
                        console.warn(`Failed to save archive snapshot (status ${archivePutRes.status})`);
                    }
                } catch (error) {
                    console.warn("Error saving archive snapshot:", error);
                }
            }

            console.log("Sync complete.");
            this.buildVersionSwitcher();

            const warning = document.getElementById('version-warning');
            if (warning) {
                warning.remove();
            }

            this.flashSaveButtons(true, '✓ Saved to GitHub');
        }

        collectFields() {
            const collected = {};
            const inputs = document.querySelectorAll('.problem-input');
            inputs.forEach(input => {
                const id = input.getAttribute('id');
                if (id) {
                    this.data[id] = input.value;
                    collected[id] = input.value;
                }
            });
            return collected;
        }

        populateFields() {
            for (const [key, value] of Object.entries(this.data)) {
                if (key === '_metadata') continue;
                const el = document.getElementById(key);
                if (el && 'value' in el) {
                    el.value = value;
                }
            }

            const interpolateElements = document.querySelectorAll('[data-interpolate]');
            interpolateElements.forEach(el => {
                const sourceId = el.getAttribute('data-interpolate');
                if (this.data[sourceId]) {
                    el.textContent = this.data[sourceId];
                } else {
                    el.textContent = "[Your answer from a previous chapter will appear here]";
                }
            });
        }

        disableFields() {
            const inputs = document.querySelectorAll('.problem-input');
            inputs.forEach(input => {
                input.disabled = true;
            });
            const buttons = document.querySelectorAll('button[onclick*="saveData"]');
            buttons.forEach(b => {
                b.disabled = true;
                b.textContent = "Archived (Read-Only)";
            });
        }
    }

    window.GitHubSync = GitHubSync;
    window.tlStudySync = new GitHubSync();

    document.addEventListener('DOMContentLoaded', async () => {
        window.tlStudySync.renderAuthUI();
        const urlParams = new URLSearchParams(window.location.search);
        if (urlParams.has('code')) {
            await window.tlStudySync.handleOAuthCallback();
        } else if (urlParams.has('installation_id') || urlParams.has('setup_action')) {
            window.history.replaceState({}, document.title, window.location.pathname);
            if (window.tlStudySync.isAuthenticated()) {
                await window.tlStudySync.discoverRepository();
                if (window.tlStudySync.isFullyConfigured()) {
                    window.tlStudySync.redirectToReturnUrlIfPresent();
                }
            } else {
                window.tlStudySync.startAuthFlow();
            }
        } else {
            await window.tlStudySync.loadData();
        }
    });
})();
