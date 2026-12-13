/**
 * cohort.js
 *
 * Manages the Seasonal Cohort Area UI and file-based API interaction.
 * Injects UI into problem sets for active topics and reads/writes to the central repository.
 */
(() => {
    if (window.cohortManager) {
        return;
    }

    function parseLocalDate(dateStr, endOfDay = false) {
        const match = typeof dateStr === 'string' && dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (match) {
            const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
            if (endOfDay) d.setHours(23, 59, 59, 999);
            return d;
        }
        const d = new Date(dateStr);
        if (endOfDay && !isNaN(d.getTime())) d.setHours(23, 59, 59, 999);
        return d;
    }

    function uint8ArrayToBase64(bytes) {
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

    class CohortManager {
        constructor() {
            this.config = null;
            this.activeTopicConfig = null;
            this.topic = this.getCurrentTopic();
            this.passphrase = null;
        }

        getCurrentTopic() {
            const pathSegments = window.location.pathname.split('/').filter(Boolean);
            if (pathSegments[0] === 'archive' && pathSegments.length > 2) {
                return pathSegments[1];
            }
            return pathSegments[0] || 'unknown-topic';
        }

        async init() {
            try {
                const res = await fetch('/cohort_config.json');
                if (res.ok) {
                    this.config = await res.json();
                    this.checkActiveStatus();
                }
            } catch (e) {
                console.error("Failed to load cohort configuration:", e);
            }
        }

        checkActiveStatus() {
            if (!this.config || !this.config.active_topics) return;

            const now = new Date();
            const activeConfig = this.config.active_topics.find(t => t.topic === this.topic);

            if (activeConfig) {
                const startDate = parseLocalDate(activeConfig.start_date, false);
                const endDate = parseLocalDate(activeConfig.end_date, true);

                if (now >= startDate && now <= endDate) {
                    this.activeTopicConfig = activeConfig;
                    this.injectUI();
                }
            }
        }

        injectUI() {
            const problemInputs = document.querySelectorAll('.problem-input');
            if (problemInputs.length === 0) return;

            problemInputs.forEach(input => {
                const problemId = input.id;
                if (!problemId) return;

                const containerEl = input.closest('.card-body') || input.parentElement;
                if (!containerEl || containerEl.querySelector(`#cohort-ui-${problemId}`)) return;

                // 1. Inject Publish Button beside the Save button (unless archived/read-only)
                const saveBtn = containerEl.querySelector('button[onclick*="saveData"]');
                if (saveBtn && !input.disabled) {
                    const publishBtn = document.createElement('button');
                    publishBtn.className = 'btn btn-outline-primary ms-2' + (saveBtn.classList.contains('mt-3') ? ' mt-3' : ' mt-2');
                    publishBtn.textContent = 'Publish to Cohort';
                    publishBtn.onclick = () => this.publishToCohort(problemId, input, publishBtn);
                    saveBtn.parentNode.insertBefore(publishBtn, saveBtn.nextSibling);
                }

                // 2. Inject "View Cohort Solutions" Link & Container
                const cohortSection = document.createElement('div');
                cohortSection.className = 'mt-4 pt-3 border-top';

                const toggleLink = document.createElement('a');
                toggleLink.href = 'javascript:void(0)';
                toggleLink.className = 'fw-bold text-decoration-none';
                toggleLink.innerHTML = '&#9656; View Cohort Solutions & Commentary';

                const uiContainer = document.createElement('div');
                uiContainer.id = `cohort-ui-${problemId}`;
                uiContainer.className = 'd-none mt-3 p-3 bg-light rounded';
                uiContainer.innerHTML = '<div class="spinner-border spinner-border-sm text-primary" role="status"></div> Loading submissions...';

                let isExpanded = false;
                toggleLink.onclick = () => {
                    isExpanded = !isExpanded;
                    if (isExpanded) {
                        toggleLink.innerHTML = '&#9662; Hide Cohort Solutions & Commentary';
                        uiContainer.classList.remove('d-none');
                        this.fetchProblemSubmissions(problemId, uiContainer);
                    } else {
                        toggleLink.innerHTML = '&#9656; View Cohort Solutions & Commentary';
                        uiContainer.classList.add('d-none');
                    }
                };

                cohortSection.appendChild(toggleLink);
                cohortSection.appendChild(uiContainer);
                containerEl.appendChild(cohortSection);
            });
        }

        async getGitHubHeaders() {
            const headers = { 'Accept': 'application/vnd.github.v3+json' };

            const token = window.tlStudySync ? window.tlStudySync.token : localStorage.getItem('tl_study_github_token');
            if (token) {
                headers['Authorization'] = `Bearer ${token}`;
            }
            return headers;
        }

        async deriveClientKey(passphrase) {
            const enc = new TextEncoder();
            const keyMaterial = await window.crypto.subtle.importKey("raw", enc.encode(passphrase), { name: "PBKDF2" }, false, ["deriveKey"]);
            return await window.crypto.subtle.deriveKey(
                { name: "PBKDF2", salt: enc.encode("tl-study-salt"), iterations: 100000, hash: "SHA-256" },
                keyMaterial,
                { name: "AES-GCM", length: 256 },
                false,
                ["encrypt", "decrypt"]
            );
        }

        async getPassphrase() {
            if (!this.passphrase) {
                this.passphrase = prompt("This cohort uses client-side encryption. Please enter the cohort passphrase:");
            }
            return this.passphrase;
        }

        async encryptPayload(payloadObj) {
            if (this.activeTopicConfig.encryption_mode !== 'client') return payloadObj;

            const passphrase = await this.getPassphrase();
            if (!passphrase) throw new Error("Passphrase required");
            const key = await this.deriveClientKey(passphrase);
            const iv = window.crypto.getRandomValues(new Uint8Array(12));
            const encoded = new TextEncoder().encode(JSON.stringify(payloadObj));
            const encrypted = await window.crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, encoded);
            return {
                encrypted: true,
                iv: uint8ArrayToBase64(iv),
                data: uint8ArrayToBase64(new Uint8Array(encrypted))
            };
        }

        async decryptPayload(contentStr) {
            if (this.activeTopicConfig.encryption_mode !== 'client') return JSON.parse(contentStr);

            try {
                const parsed = JSON.parse(contentStr);
                if (!parsed || typeof parsed !== 'object' || !parsed.encrypted) return parsed;

                const passphrase = await this.getPassphrase();
                if (!passphrase) throw new Error("Passphrase required");

                const key = await this.deriveClientKey(passphrase);
                const iv = new Uint8Array(atob(parsed.iv).split("").map(c => c.charCodeAt(0)));
                const data = new Uint8Array(atob(parsed.data).split("").map(c => c.charCodeAt(0)));
                const decrypted = await window.crypto.subtle.decrypt({ name: "AES-GCM", iv: iv }, key, data);
                return JSON.parse(new TextDecoder().decode(decrypted));
            } catch (e) {
                this.passphrase = null;
                throw new Error("Invalid passphrase or corrupted data.");
            }
        }

        getApiConfig(problemId, targetUsername = null) {
            const cohortId = this.activeTopicConfig.cohort_id || 'default';
            if (this.activeTopicConfig.proxy_url) {
                const url = new URL(this.activeTopicConfig.proxy_url);
                url.searchParams.set('action', 'cohort_read');
                url.searchParams.set('topic', this.topic);
                url.searchParams.set('cohortId', cohortId);
                url.searchParams.set('problemId', problemId);
                url.searchParams.set('encryptionMode', this.activeTopicConfig.encryption_mode || 'none');
                if (targetUsername) {
                    url.searchParams.set('targetUsername', targetUsername);
                }
                return {
                    url: url.toString(),
                    useProxy: true
                };
            }

            const targetRepo = this.activeTopicConfig.target_repo;
            let path = `cohort_data/${this.topic}/${cohortId}/${problemId}`;
            if (targetUsername) {
                path += `/${targetUsername}.json`;
            }
            return {
                url: `https://api.github.com/repos/${targetRepo}/contents/${path}`,
                useProxy: false
            };
        }

        async fetchProblemSubmissions(problemId, container) {
            const api = this.getApiConfig(problemId);

            try {
                const headers = api.useProxy ? { 'Accept': 'application/json' } : await this.getGitHubHeaders();
                const res = await fetch(api.url, { headers });

                if (res.status === 404) {
                    container.innerHTML = '<p class="text-muted mb-0">No solutions submitted yet. Be the first!</p>';
                    return;
                }

                if (!res.ok) throw new Error("Failed to fetch cohort data.");

                const files = await res.json();

                if (!Array.isArray(files) || files.length === 0) {
                    container.innerHTML = '<p class="text-muted mb-0">No solutions submitted yet.</p>';
                    return;
                }

                container.innerHTML = '<ul class="list-group list-group-flush mb-0" id="cohort-list-' + problemId + '"></ul>';
                const listEl = container.querySelector('ul');

                for (const file of files) {
                    if (!file.name.endsWith('.json')) continue;
                    const username = file.name.replace('.json', '');

                    const li = document.createElement('li');
                    li.className = 'list-group-item bg-transparent px-0 border-0 mb-2';

                    const userLink = document.createElement('a');
                    userLink.href = 'javascript:void(0)';
                    userLink.className = 'fw-bold text-dark text-decoration-none d-block p-2 bg-white rounded shadow-sm';

                    const userText = document.createTextNode(`\uD83D\uDC64 ${username} `);
                    const viewSpan = document.createElement('span');
                    viewSpan.className = 'text-muted float-end text-sm';
                    viewSpan.textContent = 'View Solution';

                    userLink.appendChild(userText);
                    userLink.appendChild(viewSpan);

                    const contentDiv = document.createElement('div');
                    contentDiv.className = 'd-none mt-2 p-3 bg-white rounded border';
                    contentDiv.innerHTML = '<div class="spinner-border spinner-border-sm text-primary" role="status"></div>';

                    let loaded = false;
                    userLink.onclick = async () => {
                        contentDiv.classList.toggle('d-none');
                        if (!loaded) {
                            contentDiv.innerHTML = '';
                            loaded = await this.loadSubmissionContent(contentDiv, problemId, username);
                        }
                    };

                    li.appendChild(userLink);
                    li.appendChild(contentDiv);
                    listEl.appendChild(li);
                }

            } catch (e) {
                console.error(e);
                container.innerHTML = '<p class="text-danger mb-0">Failed to load cohort data. Rate limit or network error.</p>';
            }
        }

        async loadSubmissionContent(container, problemId, targetUsername) {
            try {
                const api = this.getApiConfig(problemId, targetUsername);
                const headers = api.useProxy ? { 'Accept': 'application/json' } : await this.getGitHubHeaders();

                const res = await fetch(api.url, { headers });
                if (!res.ok) throw new Error("Failed to load file content.");

                const fileData = await res.json();
                const rawContent = base64ToUtf8(fileData.content);
                const data = JSON.parse(rawContent);

                const payloadToDecrypt = data.solution_data !== undefined ? data.solution_data : data;
                const decryptedSolutionData = await this.decryptPayload(JSON.stringify(payloadToDecrypt));
                const solutionText = typeof decryptedSolutionData === 'string'
                    ? decryptedSolutionData
                    : (decryptedSolutionData && typeof decryptedSolutionData.solution === 'string'
                        ? decryptedSolutionData.solution
                        : JSON.stringify(decryptedSolutionData, null, 2));

                container.innerHTML = '';

                const solutionDiv = document.createElement('div');
                const strongSol = document.createElement('strong');
                strongSol.textContent = 'Solution:';
                solutionDiv.appendChild(strongSol);
                solutionDiv.appendChild(document.createElement('br'));

                const pre = document.createElement('pre');
                pre.className = 'bg-light p-2 rounded mt-2 text-wrap';
                pre.style.fontFamily = 'inherit';
                pre.textContent = solutionText;

                solutionDiv.appendChild(pre);
                container.appendChild(solutionDiv);
                return true;
            } catch (e) {
                console.error(e);
                container.innerHTML = '';
                const errorMsg = document.createElement('p');
                errorMsg.className = 'text-danger mb-0';
                errorMsg.textContent = 'Failed to load solution. Check passphrase.';
                container.appendChild(errorMsg);
                return false;
            }
        }

        async proxyPutRequest(problemId, payload) {
            const encryptedSolution = await this.encryptPayload(payload);
            const headers = await this.getGitHubHeaders();

            if (this.activeTopicConfig.proxy_url) {
                const body = {
                    action: 'cohort_publish_solution',
                    topic: this.topic,
                    problemId: problemId,
                    solution_data: encryptedSolution,
                    cohortId: this.activeTopicConfig.cohort_id
                };

                return await fetch(this.activeTopicConfig.proxy_url, {
                    method: 'POST',
                    headers: { ...headers, 'Content-Type': 'application/json' },
                    body: JSON.stringify(body)
                });
            } else {
                throw new Error("Direct GitHub API publishing is disabled for security. Use Proxy.");
            }
        }

        async publishToCohort(problemId, inputEl, btn) {
            if (!window.tlStudySync || !window.tlStudySync.isAuthenticated()) {
                alert('Please authenticate with GitHub first before publishing to the cohort.');
                return;
            }

            const content = inputEl ? inputEl.value : '';
            if (!content || content.trim() === '') {
                alert('Cannot publish empty solution.');
                return;
            }

            const originalText = btn.textContent;
            btn.innerHTML = '<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Publishing...';
            btn.disabled = true;

            try {
                const putRes = await this.proxyPutRequest(problemId, { solution: content });

                if (putRes.ok) {
                    btn.textContent = 'Published \u2713';
                    btn.classList.replace('btn-outline-primary', 'btn-success');
                    setTimeout(() => {
                        btn.textContent = originalText;
                        btn.classList.replace('btn-success', 'btn-outline-primary');
                        btn.disabled = false;

                        const uiContainer = document.getElementById(`cohort-ui-${problemId}`);
                        if (uiContainer && !uiContainer.classList.contains('d-none')) {
                            this.fetchProblemSubmissions(problemId, uiContainer);
                        }
                    }, 2000);
                } else {
                    throw new Error(await putRes.text());
                }
            } catch (e) {
                console.error(e);
                alert("Failed to publish to cohort. Check console for details.");
                btn.textContent = originalText;
                btn.disabled = false;
            }
        }
    }

    window.CohortManager = CohortManager;
    window.cohortManager = new CohortManager();
    document.addEventListener('DOMContentLoaded', () => {
        window.cohortManager.init();
    });
})();
