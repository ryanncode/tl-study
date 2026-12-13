/**
 * cloudflare-worker.js
 *
 * Serverless Relay for exchanging GitHub OAuth Web Flow codes for an Access Token.
 * Also acts as a secure API Gateway for Private Cohort Boards, enforcing identity
 * binding and strict path constraints to prevent arbitrary writes.
 */

const ALLOWED_ORIGINS = [
  "https://study.thing.rodeo",
  "https://thing.rodeo",
  "http://localhost:3907"
];

const RATE_LIMIT_WINDOW_MS = 86400000;
const RATE_LIMIT_MAX_ENTRIES = 10000;

function getCorsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUtf8(b64) {
  const binary = atob(String(b64 || "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export default {
  // Best-effort per-isolate rate limiter for OAuth exchanges
  rateLimitMap: new Map(),

  pruneRateLimitMap(now) {
    for (const [key, record] of this.rateLimitMap.entries()) {
      if (now - record.firstRequest > RATE_LIMIT_WINDOW_MS) {
        this.rateLimitMap.delete(key);
      }
    }
    if (this.rateLimitMap.size > RATE_LIMIT_MAX_ENTRIES) {
      this.rateLimitMap.clear();
    }
  },

  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const corsHeaders = getCorsHeaders(origin);

    // Handle CORS Preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const action = url.searchParams.get("action");

    try {
      // Route: GET /?action=cohort_read
      if (request.method === "GET" && action === "cohort_read") {
        return await this.handleCohortRead(request, url, env, corsHeaders);
      }

      // Route: DELETE /?action=admin_delete_submission
      if (request.method === "DELETE" && action === "admin_delete_submission") {
        return await this.handleAdminDeleteSubmission(request, url, env, corsHeaders);
      }

      // POST / PUT Routes
      if (request.method !== "POST" && request.method !== "PUT") {
        return new Response("Method not allowed.", { status: 405, headers: corsHeaders });
      }

      const body = await request.json();
      const postAction = body.action || action;

      // Basic Spam Prevention (Rate Limiting) - Only apply to OAuth
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const now = Date.now();

      if (ip !== "unknown" && postAction === "oauth") {
        this.pruneRateLimitMap(now);
        const record = this.rateLimitMap.get(ip) || { count: 0, lastRequest: 0, firstRequest: now };

        if (now - record.firstRequest > RATE_LIMIT_WINDOW_MS) {
          record.count = 0;
          record.firstRequest = now;
        }

        const timeoutNeeded = Math.min(record.count * 2000, 30000);
        const timeSinceLast = now - record.lastRequest;

        if (timeSinceLast < timeoutNeeded) {
          return new Response(JSON.stringify({ error: `Rate limit exceeded. Please wait ${Math.ceil((timeoutNeeded - timeSinceLast) / 1000)} seconds.` }), {
            status: 429,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        if (record.count >= 50) {
          return new Response(JSON.stringify({ error: "Maximum daily authentication limit exceeded." }), {
            status: 429,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        record.count++;
        record.lastRequest = now;
        this.rateLimitMap.set(ip, record);
      }

      // Route: OAuth Token Exchange
      if (postAction === "oauth") {
        return await this.handleOAuth(body, env, corsHeaders);
      }

      // Route: Publish to Cohort Solution
      if (postAction === "cohort_publish_solution") {
        return await this.handleCohortPublishSolution(request, body, env, corsHeaders);
      }

      // Route: Admin Edit Submission
      if (postAction === "admin_edit_submission") {
        return await this.handleAdminEditSubmission(request, body, env, corsHeaders);
      }

      return new Response("Unknown action.", { status: 400, headers: corsHeaders });

    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }
  },

  async handleOAuth(body, env, corsHeaders) {
    if (!body.code) return new Response("Missing 'code'", { status: 400, headers: corsHeaders });
    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json", "User-Agent": "TL-Study" },
      body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code: body.code })
    });
    return new Response(JSON.stringify(await res.json()), {
      status: res.status,
      headers: { "Content-Type": "application/json", ...corsHeaders }
    });
  },

  async verifyGithubIdentity(authHeader) {
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new Error("Missing or invalid Authorization header.");
    }
    const res = await fetch("https://api.github.com/user", {
      headers: {
        "Authorization": authHeader,
        "User-Agent": "TL-Study-Proxy",
        "Accept": "application/vnd.github.v3+json"
      }
    });
    if (!res.ok) throw new Error("Failed to verify GitHub token.");
    const userData = await res.json();
    if (!userData.login) throw new Error("GitHub token did not return a valid user identity.");
    return userData.login;
  },

  async checkAdminStatus(authHeader, env) {
    if (!env.ADMIN_GITHUB_HANDLES) throw new Error("Admin access is not configured on this server.");
    const username = await this.verifyGithubIdentity(authHeader);
    const admins = env.ADMIN_GITHUB_HANDLES.split(",").map(a => a.trim().toLowerCase());
    if (!admins.includes(username.toLowerCase())) {
      throw new Error(`User ${username} is not authorized for admin actions.`);
    }
    return username;
  },

  async handleCohortPublishSolution(request, body, env, corsHeaders) {
    if (!env.GITHUB_COHORT_PAT) throw new Error("Server not configured for cohort proxy.");
    if (!env.TARGET_REPO) throw new Error("Server missing TARGET_REPO configuration.");

    const username = await this.verifyGithubIdentity(request.headers.get("Authorization"));

    const { topic, cohortId, problemId, solution_data } = body;
    if (!topic || !problemId || !solution_data) throw new Error("Missing required fields.");

    const safeCohortId = cohortId || "default";
    if (/[^a-zA-Z0-9\-_]/.test(topic) || /[^a-zA-Z0-9\-_]/.test(safeCohortId) || /[^a-zA-Z0-9\-_]/.test(problemId)) {
      throw new Error("Invalid path components.");
    }

    const path = `cohort_data/${topic}/${safeCohortId}/${problemId}/${username}.json`;
    const githubApiUrl = `https://api.github.com/repos/${env.TARGET_REPO}/contents/${path}`;

    let sha = null;
    let existingComments = [];

    // Fetch existing file to retrieve current SHA and preserve comments
    const getRes = await fetch(githubApiUrl, {
      headers: {
        "Authorization": `Bearer ${env.GITHUB_COHORT_PAT}`,
        "User-Agent": "TL-Study-Proxy"
      }
    });

    if (getRes.ok) {
      const existingFile = await getRes.json();
      sha = existingFile.sha;
      try {
        const rawContent = base64ToUtf8(existingFile.content);
        const parsed = JSON.parse(rawContent);
        if (parsed.comments) existingComments = parsed.comments;
      } catch (e) {}
    }

    const payload = {
      author: username,
      updated_at: new Date().toISOString(),
      solution_data: solution_data,
      comments: existingComments
    };

    const putBody = {
      message: `Cohort publish solution for ${problemId} by ${username}`,
      content: utf8ToBase64(JSON.stringify(payload))
    };
    if (sha) putBody.sha = sha;

    const res = await fetch(githubApiUrl, {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${env.GITHUB_COHORT_PAT}`,
        "Content-Type": "application/json",
        "User-Agent": "TL-Study-Proxy"
      },
      body: JSON.stringify(putBody)
    });

    return new Response(JSON.stringify(await res.json()), {
      status: res.status,
      headers: { "Content-Type": "application/json", ...corsHeaders }
    });
  },

  async handleCohortRead(request, url, env, corsHeaders) {
    if (!env.GITHUB_COHORT_PAT) throw new Error("Server not configured for cohort proxy.");
    if (!env.TARGET_REPO) throw new Error("Server missing TARGET_REPO configuration.");

    const topic = url.searchParams.get("topic");
    const cohortId = url.searchParams.get("cohortId") || "default";
    const problemId = url.searchParams.get("problemId");
    const targetUsername = url.searchParams.get("targetUsername");

    if (!topic || !problemId) throw new Error("Missing topic or problemId.");

    if (/[^a-zA-Z0-9\-_]/.test(topic) || /[^a-zA-Z0-9\-_]/.test(cohortId) || /[^a-zA-Z0-9\-_]/.test(problemId)) {
      throw new Error("Invalid path components.");
    }

    let path = `cohort_data/${topic}/${cohortId}/${problemId}`;
    if (targetUsername) {
      if (/[^a-zA-Z0-9\-_]/.test(targetUsername)) throw new Error("Invalid username format.");
      path += `/${targetUsername}.json`;
    }

    const githubApiUrl = `https://api.github.com/repos/${env.TARGET_REPO}/contents/${path}`;
    const res = await fetch(githubApiUrl, {
      headers: {
        "Authorization": `Bearer ${env.GITHUB_COHORT_PAT}`,
        "User-Agent": "TL-Study-Proxy",
        "Accept": "application/vnd.github.v3+json"
      }
    });

    const data = await res.json();
    return new Response(JSON.stringify(data), {
      status: res.status,
      headers: { "Content-Type": "application/json", ...corsHeaders }
    });
  },

  async handleAdminDeleteSubmission(request, url, env, corsHeaders) {
    try {
      await this.checkAdminStatus(request.headers.get("Authorization"), env);

      const topic = url.searchParams.get("topic");
      const cohortId = url.searchParams.get("cohortId") || "default";
      const problemId = url.searchParams.get("problemId");
      const targetUsername = url.searchParams.get("targetUsername");

      if (!topic || !problemId || !targetUsername) throw new Error("Missing required path components for deletion.");

      if (/[^a-zA-Z0-9\-_]/.test(topic) || /[^a-zA-Z0-9\-_]/.test(cohortId) || /[^a-zA-Z0-9\-_]/.test(problemId) || /[^a-zA-Z0-9\-_]/.test(targetUsername)) {
        throw new Error("Invalid path components.");
      }

      const path = `cohort_data/${topic}/${cohortId}/${problemId}/${targetUsername}.json`;
      const githubApiUrl = `https://api.github.com/repos/${env.TARGET_REPO}/contents/${path}`;

      const getRes = await fetch(githubApiUrl, {
        headers: { "Authorization": `Bearer ${env.GITHUB_COHORT_PAT}`, "User-Agent": "TL-Study-Proxy" }
      });
      if (!getRes.ok) throw new Error("Could not find file to delete.");
      const existingFile = await getRes.json();

      const res = await fetch(githubApiUrl, {
        method: "DELETE",
        headers: { "Authorization": `Bearer ${env.GITHUB_COHORT_PAT}`, "Content-Type": "application/json", "User-Agent": "TL-Study-Proxy" },
        body: JSON.stringify({
          message: `Admin deleted submission for ${targetUsername}`,
          sha: existingFile.sha
        })
      });

      return new Response(JSON.stringify(await res.json()), { status: res.status, headers: { "Content-Type": "application/json", ...corsHeaders } });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } });
    }
  },

  async handleAdminEditSubmission(request, body, env, corsHeaders) {
    try {
      const adminUsername = await this.checkAdminStatus(request.headers.get("Authorization"), env);

      const { topic, cohortId, problemId, targetUsername, solution_data, comments } = body;
      if (!topic || !problemId || !targetUsername) throw new Error("Missing required fields for admin edit.");

      const safeCohortId = cohortId || "default";

      if (/[^a-zA-Z0-9\-_]/.test(topic) || /[^a-zA-Z0-9\-_]/.test(safeCohortId) || /[^a-zA-Z0-9\-_]/.test(problemId) || /[^a-zA-Z0-9\-_]/.test(targetUsername)) {
        throw new Error("Invalid path components.");
      }

      const path = `cohort_data/${topic}/${safeCohortId}/${problemId}/${targetUsername}.json`;
      const githubApiUrl = `https://api.github.com/repos/${env.TARGET_REPO}/contents/${path}`;

      const getRes = await fetch(githubApiUrl, {
        headers: { "Authorization": `Bearer ${env.GITHUB_COHORT_PAT}`, "User-Agent": "TL-Study-Proxy" }
      });
      if (!getRes.ok) throw new Error("Could not find file to edit.");
      const existingFile = await getRes.json();

      const payload = {
        author: targetUsername,
        updated_at: new Date().toISOString(),
        solution_data: solution_data,
        comments: comments || []
      };

      const res = await fetch(githubApiUrl, {
        method: "PUT",
        headers: { "Authorization": `Bearer ${env.GITHUB_COHORT_PAT}`, "Content-Type": "application/json", "User-Agent": "TL-Study-Proxy" },
        body: JSON.stringify({
          message: `Admin ${adminUsername} edited submission for ${targetUsername}`,
          content: utf8ToBase64(JSON.stringify(payload)),
          sha: existingFile.sha
        })
      });

      return new Response(JSON.stringify(await res.json()), { status: res.status, headers: { "Content-Type": "application/json", ...corsHeaders } });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } });
    }
  }
};
