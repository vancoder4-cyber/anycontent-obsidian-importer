/*
 * AnyContent Vault Importer for Obsidian
 *
 * Paste a Douyin / TikTok / WeChat Official Account / YouTube link, the plugin
 * sends it to a local backend that transcribes (ASR / OCR / scrape) the content
 * and writes a clean Markdown note into your vault.
 *
 * Backend repo: https://github.com/vancoder4-cyber/anycontent-obsidian-backend
 */
"use strict";

Object.defineProperty(exports, "__esModule", { value: true });

const obsidian = require("obsidian");

/* -------------------------------------------------------------------------- */
/*  Settings                                                                   */
/* -------------------------------------------------------------------------- */

const DEFAULT_SETTINGS = {
	backendUrl: "http://127.0.0.1:8080",
	apiKey: "",
	rawFolder: "raw",
	filenamePattern: "{date}-{author}-{platform}-{title}",
	saveVideoLocally: false,
	mediaFolder: "media",
	openAfterImport: true,
	inboxFolder: "_anycontent-inbox",
	inboxAutoConsume: true,
};

/* -------------------------------------------------------------------------- */
/*  Plugin                                                                     */
/* -------------------------------------------------------------------------- */

class AnyContentVaultImporterPlugin extends obsidian.Plugin {
	constructor() {
		super(...arguments);
		this.settings = DEFAULT_SETTINGS;
	}

	async onload() {
		await this.loadSettings();

		this.addRibbonIcon("download", "Import to vault", () => {
			new ImportModal(this.app, this).open();
		});

		this.addCommand({
			id: "import-url",
			name: "Import URL to vault",
			callback: () => {
				new ImportModal(this.app, this).open();
			},
		});

		this.addCommand({
			id: "import-url-from-clipboard",
			name: "Import URL from clipboard",
			callback: async () => {
				try {
					const text = await navigator.clipboard.readText();
					if (!text) {
						new obsidian.Notice("Clipboard is empty");
						return;
					}
					const modal = new ImportModal(this.app, this);
					modal.prefill = text;
					modal.open();
				} catch (e) {
					new obsidian.Notice("Could not read clipboard: " + e.message);
				}
			},
		});

		this.addSettingTab(new AnyContentVaultImporterSettingTab(this.app, this));

		// ---- Inbox folder watcher (Claude / 外部脚本可以扔 .txt 到这里触发导入) ----
		this.registerEvent(
			this.app.vault.on("create", (file) => {
				this.onInboxCreate(file);
			})
		);
		this.app.workspace.onLayoutReady(() => {
			// sweep the inbox at startup in case anything was queued offline
			this.processInboxFolder().catch((e) =>
				console.error("[AnyContentImporter] processInboxFolder", e)
			);
		});

		// fallback periodic sweep — protects against missed file-system events
		this.registerInterval(
			window.setInterval(() => {
				if (!this.settings.inboxAutoConsume) return;
				this.processInboxFolder().catch((e) =>
					console.error("[AnyContentImporter] periodic processInboxFolder", e)
				);
			}, 60000)
		);
	}

	onunload() {}

	/* ----------------------------- Inbox flow ----------------------------- */

	async onInboxCreate(file) {
		if (!this.settings.inboxAutoConsume) return;
		if (!(file instanceof obsidian.TFile)) return;
		const inbox = this.settings.inboxFolder;
		if (!inbox) return;
		// must be inside inbox folder but NOT inside the _done/ sub-folder
		if (!file.path.startsWith(inbox + "/")) return;
		if (file.path.includes(inbox + "/_done/")) return;
		if (file.extension !== "txt" && file.extension !== "md") return;
		// give the file write a moment to settle (external mounts may not be atomic)
		setTimeout(() => {
			this.processInboxFile(file).catch((e) =>
				console.error("[AnyContentImporter] processInboxFile", e)
			);
		}, 800);
	}

	async processInboxFile(file) {
		try {
			const text = await this.app.vault.read(file);
			if (!text.trim()) return;
			new obsidian.Notice(`[Inbox] received ${file.name}, importing...`);
			await this.importFromShareText(text, (msg) => {
				console.log("[AnyContentImporter inbox]", msg);
			});
			// move processed file into _done/
			const doneFolder = `${this.settings.inboxFolder}/_done`;
			await ensureFolder(this.app, doneFolder);
			const newPath = obsidian.normalizePath(`${doneFolder}/${file.name}`);
			// the original may have been moved by something else; re-fetch
			const cur = this.app.vault.getAbstractFileByPath(file.path);
			if (cur instanceof obsidian.TFile) {
				await this.app.fileManager.renameFile(cur, newPath);
			}
			new obsidian.Notice(`[Inbox] imported ${file.name}`);
		} catch (e) {
			console.error("[AnyContentImporter inbox]", e);
			new obsidian.Notice(`[Inbox] failed to import ${file.name}: ${e.message}`);
		}
	}

	async processInboxFolder() {
		const folder = this.app.vault.getAbstractFileByPath(this.settings.inboxFolder);
		if (!folder || !(folder instanceof obsidian.TFolder)) return;
		for (const child of folder.children) {
			if (
				child instanceof obsidian.TFile &&
				(child.extension === "txt" || child.extension === "md") &&
				!child.path.includes("/_done/")
			) {
				await this.processInboxFile(child);
			}
		}
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	/* -------------------------- Core import flow -------------------------- */

	async importFromShareText(shareText, statusCb) {
		const url = extractSupportedUrl(shareText);
		if (!url) {
			throw new Error("No supported URL found. Supports Douyin / TikTok / WeChat Official Account / YouTube.");
		}

		const author = extractAuthor(shareText);

		statusCb && statusCb(`Resolving: ${url}`);

		await this.healthCheck();

		statusCb && statusCb(`Extracting / transcribing, this may take 30s - a few minutes...`);
		const extract = await this.callExtract(url);

		// Prefer backend-reported platform (more accurate), fall back to local detect
		const platform = extract.platform || detectPlatform(url);
		const postType = extract.post_type || "video";

		const statusMsg = {
			tuwen: `Image post: OCR done on ${extract.image_count || 0} image(s)`,
			article: `WeChat article: ${(extract.text || "").length} chars`,
			video: platform === "youtube" ? `YouTube transcript extracted` : `Video: transcript ready`,
		}[postType] || `Extracted`;
		statusCb && statusCb(statusMsg);

		// 作者：抖音从 share text 解析；微信/YouTube 用后端返回的 author
		const finalAuthor = author || extract.author || "";

		const md = renderMarkdown({
			title: extract.title,
			videoId: extract.video_id,
			downloadUrl: extract.download_url,
			sourceUrl: url,
			transcript: extract.text,
			platform: platform,
			author: finalAuthor,
			postType: postType,
			images: extract.images || [],
			desc: extract.desc || "",
			imagesMarkdown: extract.images_markdown || "",
			// Phase 2 新字段
			account: extract.account || "",
			publishTime: extract.publish_time || "",
			thumbnail: extract.thumbnail || "",
		});

		await ensureFolder(this.app, this.settings.rawFolder);
		const filename = this.formatFilename(extract.title, extract.video_id, platform, finalAuthor);
		const notePath = obsidian.normalizePath(`${this.settings.rawFolder}/${filename}.md`);

		let videoPath;
		if (this.settings.saveVideoLocally && extract.download_url) {
			statusCb && statusCb(`Downloading no-watermark video...`);
			const mediaDir = obsidian.normalizePath(
				`${this.settings.rawFolder}/${this.settings.mediaFolder}`
			);
			await ensureFolder(this.app, mediaDir);
			videoPath = await this.downloadVideo(extract.download_url, mediaDir, filename);
		}

		const finalMd = videoPath
			? md + `\n\n## Local video\n\n![[${videoPath}]]\n`
			: md;

		const existing = this.app.vault.getAbstractFileByPath(notePath);
		let file;
		if (existing instanceof obsidian.TFile) {
			await this.app.vault.modify(existing, finalMd);
			file = existing;
		} else {
			file = await this.app.vault.create(notePath, finalMd);
		}

		statusCb && statusCb(`Wrote ${notePath}`);

		if (this.settings.openAfterImport) {
			await this.app.workspace.getLeaf(false).openFile(file);
		}

		return file;
	}

	formatFilename(title, videoId, platform, author) {
		const date = new Date().toISOString().slice(0, 10);
		const fullTitle = title || "untitled";
		// Douyin titles are often a long caption; truncate to first sentence or 40 chars.
		// Only Chinese sentence punctuation + newline — DON'T split on ASCII `.` because
		// Chinese titles often contain decimals like "月入7.7万" that would be truncated.
		const shortTitle = sanitizeFilename(
			fullTitle.split(/[。！？\n]/)[0].slice(0, 40)
		);
		const safeAuthor = author ? sanitizeFilename(author) : "unknown-author";
		return sanitizeFilename(
			this.settings.filenamePattern
				.replaceAll("{title}", shortTitle)
				.replaceAll("{videoId}", videoId || "")
				.replaceAll("{date}", date)
				.replaceAll("{platform}", platform)
				.replaceAll("{author}", safeAuthor)
		);
	}

	/* ----------------------------- Backend HTTP --------------------------- */

	get baseUrl() {
		return this.settings.backendUrl.replace(/\/+$/, "");
	}

	async healthCheck() {
		let r;
		try {
			r = await obsidian.requestUrl({
				url: `${this.baseUrl}/api/health`,
				method: "GET",
				throw: false,
			});
		} catch (e) {
			throw new Error(
				`Cannot reach backend at ${this.baseUrl}. Is it running?\nReason: ${e.message}`
			);
		}
		if (r.status >= 400) {
			throw new Error(`Backend health returned ${r.status}`);
		}
		const data = r.json || {};
		if (data.status !== "ok") {
			throw new Error("Backend health check did not pass");
		}
		// Don't block on missing API_KEY — image posts don't need it,
		// and the backend returns a useful error for video posts.
		if (!data.api_key_configured && !this.settings.apiKey) {
			console.warn(
				"[AnyContentImporter] Backend has no API_KEY configured. Video / OCR will fail; WeChat / YouTube text still works."
			);
		}
	}

	async callExtract(url) {
		const r = await obsidian.requestUrl({
			url: `${this.baseUrl}/api/video/extract`,
			method: "POST",
			contentType: "application/json",
			body: JSON.stringify({ url: url, api_key: this.settings.apiKey }),
			throw: false,
		});
		if (r.status >= 400) {
			throw new Error(`Backend returned ${r.status}: ${r.text}`);
		}
		const data = r.json || {};
		if (!data.success) {
			throw new Error(`Extract failed: ${data.error || "unknown error"}`);
		}
		return data;
	}

	async downloadVideo(downloadUrl, folder, baseFilename) {
		const params = new URLSearchParams({
			url: downloadUrl,
			filename: `${baseFilename}.mp4`,
		});
		const r = await obsidian.requestUrl({
			url: `${this.baseUrl}/api/video/download?${params.toString()}`,
			method: "GET",
			throw: false,
		});
		if (r.status >= 400) {
			throw new Error(`Video download failed: ${r.status}`);
		}
		const path = obsidian.normalizePath(`${folder}/${baseFilename}.mp4`);
		await this.app.vault.adapter.writeBinary(path, r.arrayBuffer);
		return path;
	}
}

/* -------------------------------------------------------------------------- */
/*  Modal                                                                      */
/* -------------------------------------------------------------------------- */

class ImportModal extends obsidian.Modal {
	constructor(app, plugin) {
		super(app);
		this.plugin = plugin;
		this.prefill = "";
		this.statusEl = null;
		this.importBtn = null;
		this.textArea = null;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.addClass("anycontent-vault-importer-modal");
		contentEl.empty();

		contentEl.createEl("h2", { text: "Import to vault" });
		contentEl.createEl("p", {
			text: "Paste a Douyin / TikTok / WeChat Official Account / YouTube URL (or full share text). The result is written to your raw folder.",
			cls: "setting-item-description",
		});

		this.textArea = contentEl.createEl("textarea", {
			attr: {
				placeholder:
					"https://v.douyin.com/...   /   https://www.tiktok.com/@user/video/...   /   https://mp.weixin.qq.com/s/...   /   https://www.youtube.com/watch?v=...",
			},
		});
		if (this.prefill) this.textArea.value = this.prefill;
		this.textArea.focus();

		this.statusEl = contentEl.createDiv({ cls: "status" });

		const btnRow = contentEl.createDiv({ cls: "button-row" });
		const cancel = btnRow.createEl("button", { text: "Cancel" });
		cancel.onclick = () => this.close();

		this.importBtn = btnRow.createEl("button", {
			text: "Import",
			cls: "mod-cta",
		});
		this.importBtn.onclick = () => {
			this.runImport();
		};

		this.scope.register(["Mod"], "Enter", () => {
			this.runImport();
			return false;
		});
	}

	onClose() {
		this.contentEl.empty();
	}

	async runImport() {
		if (!this.textArea || !this.importBtn || !this.statusEl) return;
		const text = this.textArea.value.trim();
		if (!text) {
			new obsidian.Notice("Paste a URL first");
			return;
		}

		this.importBtn.disabled = true;
		this.importBtn.setText("Working...");

		try {
			const file = await this.plugin.importFromShareText(text, (msg) => {
				if (this.statusEl) this.statusEl.setText(msg);
			});
			new obsidian.Notice(`Imported to ${file.path}`);
			this.close();
		} catch (e) {
			const msg = e.message || String(e);
			console.error("[AnyContentImporter]", e);
			if (this.statusEl) {
				this.statusEl.empty();
				this.statusEl.createEl("strong", { text: "Failed: " });
				this.statusEl.createSpan({ text: msg });
			}
			new obsidian.Notice("Import failed, see modal for details");
		} finally {
			this.importBtn.disabled = false;
			this.importBtn.setText("Import");
		}
	}
}

/* -------------------------------------------------------------------------- */
/*  Settings tab                                                               */
/* -------------------------------------------------------------------------- */

class AnyContentVaultImporterSettingTab extends obsidian.PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();

		new obsidian.Setting(containerEl)
			.setName("Backend URL")
			.setDesc("Address of the anycontent-obsidian-backend. Defaults to local port 8080.")
			.addText((t) =>
				t
					.setPlaceholder("http://127.0.0.1:8080")
					.setValue(this.plugin.settings.backendUrl)
					.onChange(async (v) => {
						this.plugin.settings.backendUrl = v.trim();
						await this.plugin.saveSettings();
					})
			);

		new obsidian.Setting(containerEl)
			.setName("API key (SiliconFlow / SenseVoice etc.)")
			.setDesc(
				"Leave blank to use the API_KEY exported when starting the backend. Free signup at https://cloud.siliconflow.cn/. Required for video ASR and image OCR."
			)
			.addText((t) => {
				t.inputEl.type = "password";
				t.setPlaceholder("sk-...")
					.setValue(this.plugin.settings.apiKey)
					.onChange(async (v) => {
						this.plugin.settings.apiKey = v.trim();
						await this.plugin.saveSettings();
					});
			});

		new obsidian.Setting(containerEl)
			.setName("Raw folder")
			.setDesc("Relative path inside the vault. Imported Markdown notes are written here.")
			.addText((t) =>
				t
					.setPlaceholder("raw")
					.setValue(this.plugin.settings.rawFolder)
					.onChange(async (v) => {
						this.plugin.settings.rawFolder = v.trim() || "raw";
						await this.plugin.saveSettings();
					})
			);

		new obsidian.Setting(containerEl)
			.setName("Filename pattern")
			.setDesc("Available tokens: {title} {videoId} {date} {platform} {author}")
			.addText((t) =>
				t
					.setPlaceholder("{date}-{author}-{platform}-{title}")
					.setValue(this.plugin.settings.filenamePattern)
					.onChange(async (v) => {
						this.plugin.settings.filenamePattern =
							v.trim() || "{date}-{author}-{platform}-{title}";
						await this.plugin.saveSettings();
					})
			);

		new obsidian.Setting(containerEl)
			.setName("Save no-watermark video locally")
			.setDesc(
				"For Douyin / TikTok videos, also download the MP4 into raw/<media>/ and embed it at the end of the note."
			)
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.saveVideoLocally)
					.onChange(async (v) => {
						this.plugin.settings.saveVideoLocally = v;
						await this.plugin.saveSettings();
					})
			);

		new obsidian.Setting(containerEl)
			.setName("Media subfolder name")
			.setDesc("Video subdirectory under the raw folder.")
			.addText((t) =>
				t
					.setPlaceholder("media")
					.setValue(this.plugin.settings.mediaFolder)
					.onChange(async (v) => {
						this.plugin.settings.mediaFolder = v.trim() || "media";
						await this.plugin.saveSettings();
					})
			);

		new obsidian.Setting(containerEl)
			.setName("Open note after import")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.openAfterImport)
					.onChange(async (v) => {
						this.plugin.settings.openAfterImport = v;
						await this.plugin.saveSettings();
					})
			);

		containerEl.createEl("h3", { text: "Inbox (remote trigger)" });
		containerEl.createEl("p", {
			text:
				"When inbox auto-consume is on, any .txt / .md file written into the inbox folder is treated as share text and imported automatically. " +
				"Useful for pairing with external scripts (\"write a file, get a note\").",
			cls: "setting-item-description",
		});

		new obsidian.Setting(containerEl)
			.setName("Inbox folder")
			.setDesc("Relative path inside the vault. Processed files are moved into the _done/ subfolder.")
			.addText((t) =>
				t
					.setPlaceholder("_anycontent-inbox")
					.setValue(this.plugin.settings.inboxFolder)
					.onChange(async (v) => {
						this.plugin.settings.inboxFolder = v.trim() || "_anycontent-inbox";
						await this.plugin.saveSettings();
					})
			);

		new obsidian.Setting(containerEl)
			.setName("Inbox auto-consume")
			.setDesc("When enabled, new .txt / .md files inside the inbox folder are imported automatically.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.inboxAutoConsume)
					.onChange(async (v) => {
						this.plugin.settings.inboxAutoConsume = v;
						await this.plugin.saveSettings();
					})
			);

		containerEl.createEl("hr");
		const help = containerEl.createDiv();
		help.createEl("h3", { text: "Starting the backend" });
		const code = help.createEl("pre");
		code.createEl("code", {
			text: [
				"git clone https://github.com/vancoder4-cyber/anycontent-obsidian-backend",
				"cd anycontent-obsidian-backend",
				"uv sync",
				"export API_KEY=sk-your-siliconflow-key",
				"uv run python web/app.py    # listens on :8080",
			].join("\n"),
		});
		help.createEl("p", {
			text: "The plugin only makes a single HTTP call to your local backend each time you import. No data is sent to any third-party service by the plugin itself.",
			cls: "setting-item-description",
		});
	}
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

// URL chars limited to RFC-3986 unreserved/reserved + %; this stops the match
// at any Chinese punctuation or whitespace that often follows a pasted link.
// Phase 2 起，支持抖音/TikTok + 微信公众号 + YouTube
const SUPPORTED_URL_REGEX =
	/(https?:\/\/(?:v\.douyin\.com|www\.douyin\.com|www\.iesdouyin\.com|www\.tiktok\.com|vm\.tiktok\.com|vt\.tiktok\.com|mp\.weixin\.qq\.com|www\.youtube\.com|youtube\.com|youtu\.be|m\.youtube\.com)[A-Za-z0-9\-._~:\/?#\[\]@!$&'()*+,;=%]+)/i;

function extractSupportedUrl(text) {
	const m = text.match(SUPPORTED_URL_REGEX);
	if (!m) return null;
	let url = m[1];
	url = url.replace(/_+$/u, "").replace(/\*+$/u, "");
	url = url.replace(/[,;.!?'")\]]+$/u, "");
	return url;
}

function detectPlatform(url) {
	if (/mp\.weixin\.qq\.com/i.test(url)) return "wechat";
	if (/(?:youtube\.com|youtu\.be)/i.test(url)) return "youtube";
	if (/tiktok\.com/i.test(url)) return "tiktok";
	return "douyin";
}

function extractAuthor(text) {
	// 抖音 share 文本格式：
	//   视频：【XX的作品】
	//   图文：【XX的图文作品】
	const m = text.match(/【(.+?)的(?:图文|视频)?作品】/);
	if (m) return m[1].trim();
	return null;
}

function sanitizeFilename(name) {
	return name
		.replace(/[\\/:*?"<>|#\^\[\]]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

async function ensureFolder(app, folder) {
	const path = obsidian.normalizePath(folder);
	if (!path) return;
	const adapter = app.vault.adapter;
	if (await adapter.exists(path)) return;
	try {
		await app.vault.createFolder(path);
	} catch (e) {
		if (!(await adapter.exists(path))) throw e;
	}
}

function renderMarkdown(i) {
	const now = new Date();
	const local = now.toLocaleString();
	// YYYY-MM-DD HH:MM 本地时间，sv-SE locale 是 ISO-like 格式
	const created = now
		.toLocaleString("sv-SE", {
			year: "numeric", month: "2-digit", day: "2-digit",
			hour: "2-digit", minute: "2-digit",
		})
		.replace(",", "");

	const postType = i.postType || "video";
	const isTuwen = postType === "tuwen";
	const isArticle = postType === "article";  // WeChat 公众号

	// source_type 映射
	const sourceType = isTuwen ? "image_post" : isArticle ? "article" : "video";

	// 抖音 title 常是整段长描述：取第一句 / 80 字内当短标题
	// 微信 / YouTube title 通常本身就短，无需截
	const fullTitle = (i.title || "").trim();
	const shortTitle = (isArticle || i.platform === "youtube")
		? fullTitle.slice(0, 100) || "Untitled"
		: (fullTitle.split(/[。！？\n]/)[0].slice(0, 80) || "Untitled");

	const fmLines = [
		"---",
		`title: ${jsonString(shortTitle)}`,
		`source: ${i.sourceUrl}`,
	];
	if (i.author) {
		fmLines.push(`author:`, `  - "[[${i.author}]]"`);
	}
	if (i.account && i.account !== i.author) {
		// WeChat 的 "公众号名"——和 author 不同时单独标
		fmLines.push(`account: "[[${i.account}]]"`);
	}
	fmLines.push(
		`platform: ${i.platform}`,
		`source_type: ${sourceType}`,
		`post_type: ${postType}`,
		`${isTuwen ? "post_id" : isArticle ? "article_id" : "video_id"}: "${i.videoId || ""}"`,
		`created: ${created}`
	);
	if (i.publishTime) {
		fmLines.push(`published: ${jsonString(i.publishTime)}`);
	}
	if (i.thumbnail) {
		fmLines.push(`thumbnail: ${i.thumbnail}`);
	}
	if (i.downloadUrl && !isTuwen && !isArticle) {
		fmLines.push(`no_watermark_url: ${i.downloadUrl}`);
	}
	if (isTuwen && Array.isArray(i.images) && i.images.length > 0) {
		fmLines.push(`image_count: ${i.images.length}`);
	}
	if (fullTitle && fullTitle.length > shortTitle.length && !isArticle) {
		// article 的 title 已经是真正 title 了，不当 description
		fmLines.push(`description: ${jsonString(fullTitle.slice(0, 400))}`);
	}
	if (i.desc && isArticle) {
		// WeChat 的 desc 是文章摘要（og:description）
		fmLines.push(`description: ${jsonString(i.desc.slice(0, 400))}`);
	}
	fmLines.push(
		`tags:`,
		`  - clippings`,
		`  - ${i.platform}`,
		`  - ${sourceType}`,
		`capture_method: anycontent-vault-importer`,
		"---"
	);
	const fm = fmLines.join("\n");

	const linkLine = isTuwen
		? `> [Original post](${i.sourceUrl}) · image post · ${(i.images || []).length} image(s) · imported ${local}`
		: isArticle
			? `> [Original article](${i.sourceUrl}) · WeChat Official Account · imported ${local}`
			: i.platform === "youtube"
				? `> [Original video](${i.sourceUrl}) · YouTube · imported ${local}`
				: i.downloadUrl
					? `> [Original video](${i.sourceUrl}) · [no-watermark mp4](${i.downloadUrl}) · imported ${local}`
					: `> [Original video](${i.sourceUrl}) · imported ${local}`;

	const sections = [
		`# ${shortTitle}`,
		``,
		linkLine,
		``,
	];

	// Video: show original caption (if longer than shortTitle) + transcript
	// Image post / article: desc plays a different role, no "original caption" section
	if (!isTuwen && !isArticle && fullTitle && fullTitle.length > shortTitle.length) {
		sections.push(
			`## Original caption`,
			``,
			`> ${fullTitle.replace(/\n/g, "\n> ")}`,
			``
		);
	}

	if (isArticle) {
		// WeChat: transcript is the full article markdown (with inline images)
		sections.push(
			`## Body`,
			``,
			(i.transcript || "").trim() || "(no body)",
			``
		);
	} else if (isTuwen) {
		// Image post: prefer the OCR-derived markdown, also include desc,
		// list image URLs in a collapsed section as a backup
		const desc = (i.desc || "").trim();
		const ocrMd = (i.imagesMarkdown || "").trim();

		if (desc) {
			sections.push(`## Description`, ``, desc, ``);
		}

		if (ocrMd) {
			sections.push(`## Image content (OCR)`, ``, ocrMd, ``);
		} else {
			// No OCR result — render the raw images as a fallback
			sections.push(`## Images`, ``, `> OCR not available (missing API key or all attempts failed). Original images below:`, ``);
			(i.images || []).forEach((url, idx) => {
				sections.push(`![Image ${idx + 1}](${url})`, ``);
			});
		}

		// Always include image URLs in a collapsed section as a backup / audit trail
		if (Array.isArray(i.images) && i.images.length > 0) {
			sections.push(
				`<details>`,
				`<summary>Original image URLs (${i.images.length}, for reference)</summary>`,
				``
			);
			i.images.forEach((url, idx) => {
				sections.push(`${idx + 1}. <${url}>`);
			});
			sections.push(``, `</details>`, ``);
		}
	} else {
		// Video post: ASR transcript
		sections.push(
			`## Transcript`,
			``,
			(i.transcript || "").trim() || "(no transcript)",
			``
		);
	}

	sections.push(
		`---`,
		``,
		`## Notes`,
		``,
		`(add your thoughts here, link to other notes, etc.)`,
		``
	);

	return `${fm}\n\n${sections.join("\n")}`;
}

function jsonString(s) {
	return JSON.stringify(s || "").replace(/\n/g, " ");
}

module.exports = AnyContentVaultImporterPlugin;
module.exports.default = AnyContentVaultImporterPlugin;
