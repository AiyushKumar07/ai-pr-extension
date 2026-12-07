# 🤖 Github PR-Scribe-AI

> A browser extension that writes GitHub pull request titles and descriptions from your commits and code diff, using OpenAI, Google Gemini, Claude (Anthropic) or Amazon Bedrock.

[![Web Store](https://img.shields.io/badge/Web%20Store-Install-blue?logo=google-chrome)](https://chromewebstore.google.com/detail/github-pr-scribe-ai/ajnplipmiafledgelgdajdfepjamafml/reviews)
[![Version](https://img.shields.io/badge/version-2.0.0-brightgreen.svg)](https://github.com/AiyushKumar07/ai-pr-extension)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## ✨ Features

- **Four providers**: OpenAI, Gemini, Claude (Anthropic) and Amazon Bedrock.
- **Always-current models**: when you add a key, the extension loads every chat model your key can use. Lists refresh every 24 hours, after each update, or when you press **Refresh**.
- **Write and Rewrite on GitHub**: a small pill inside the PR title and description fields writes just that field. Progress, errors and **Undo** appear at the foot of the description.
- **Intent-aware**: reads commit messages to explain *why* the changes were made, not only what changed.
- **Templates**: two built-in description templates, plus your own, edited as simple section chips.
- **Secure by design**: keys are encrypted on your device and never enter the GitHub page (see [Security](#-security)).
- **Searchable model picker**, a live diff summary (lines added and removed, files, commits), and **Cancel** while writing.
- **Light & dark theme** that follows your system by default.

## 🚀 Quick start

1. Install from the [Chrome Web Store](https://chromewebstore.google.com/detail/github-pr-scribe-ai/ajnplipmiafledgelgdajdfepjamafml/reviews), or load it unpacked (see [Development](#-development)).
2. Click the extension icon, open the **Keys** tab, press **Add key**, paste a key and press **Save**. The key is checked right away and its models are loaded.
3. Open a GitHub **Compare & pull request** page.
4. Either press **Generate title and description** in the popup, or click **Write** / **Rewrite** inside the title or description field.

### Getting a key

| Provider | Where | Notes |
| --- | --- | --- |
| OpenAI | [platform.openai.com/api-keys](https://platform.openai.com/api-keys) | |
| Gemini | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) | |
| Claude | [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys) | Chrome asks once for permission to reach `api.anthropic.com`. |
| Amazon Bedrock | Bedrock console → **API keys** | Pick the AWS region your models are enabled in. Chrome asks once for permission to reach `*.amazonaws.com`. Both foundation models and cross-region inference profiles (e.g. `us.anthropic.…`) are listed. |

## 🔒 Security

- **Keys never touch the GitHub page.** The content script only reads the diff and fills the fields. All AI requests are made by the extension's background service worker, which is the only place keys are decrypted.
- **Encrypted at rest.** Keys are encrypted with AES-GCM using a non-extractable key held in the extension's own IndexedDB. `chrome.storage` only holds ciphertext. Keys saved by older versions are migrated automatically. (This protects against casual inspection and against code running on web pages. It cannot protect against malware with full control of your browser profile.)
- **Write-only keys.** Once saved, a key is never shown again; the popup only displays `••••last4`. Replace or remove it at any time.
- **Validated before saving.** A key is stored only if it can list models.
- **Locked-down messaging.** Only the extension's own pages can save or remove keys; GitHub tabs can only ask for a generation.
- **Least privilege.** Claude and Bedrock hosts are optional permissions, requested only when you add those keys and released when you remove them. A strict Content Security Policy limits network access to the four provider APIs. The popup loads no remote fonts or scripts (Geist is bundled).
- **No key in URLs.** Gemini keys are sent in the `x-goog-api-key` header, not the query string.
- **Privacy.** OpenAI requests use `store: false`. Diffs are sent only to the provider you choose, and only when you click Generate.
- **Prompt-injection guard.** Repository content is passed as clearly delimited, untrusted data. Generated text is only ever placed in the form fields for you to review.

## 📋 Templates

Open the **Templates** tab. Pick a built-in template or press **New template**. Add sections as chips in two groups:

- **Always included**: the model writes these every time (e.g. Purpose, Summary of Changes).
- **Only when relevant**: written only when the changes call for them (e.g. Screenshots, Testing).

Type a section name and press Enter to add it; press × on a chip to remove it.

## 🛠️ Development

```bash
git clone https://github.com/AiyushKumar07/ai-pr-extension.git
cd ai-pr-extension
npm install   # only needed for formatting (prettier)
```

Load it in Chrome: `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select this folder.

### Project structure

```
manifest.json        MV3 manifest (module service worker, CSP, optional hosts)
background.js        Service worker: message router, key handling, generation
content.js           GitHub page: diff/commit parsing, Write/Rewrite pills, fill, undo, cancel
popup.html/css/js    Popup UI: Write, Keys and Templates tabs, model picker, template editor
fonts/               Geist and Geist Mono (SIL Open Font License, see fonts/LICENSE.txt)
lib/providers.js     OpenAI (Responses API), Gemini, Claude, Bedrock (Converse) adapters
lib/prompt.js        Prompt builder and output parser
lib/secure-store.js  Encrypted key storage and migration
lib/templates.js     Built-in templates and template parsing
```

### Adding a provider

Add an adapter to `lib/providers.js` with `listModels({ key, region })` and `generate({ key, model, system, prompt, modelInfo })`. Then add it to `PROVIDER_UI` in `popup.js`, add its host to `manifest.json` (host permissions and CSP `connect-src`), and add a preferred default model in `background.js`.

## 🐛 Troubleshooting

- **No Write / Rewrite pills**: refresh the GitHub tab once after installing or updating, then open **Create pull request** on a compare page.
- **"Needs attention" on a provider**: the key was rejected or the model list couldn't load. Replace the key or press **Refresh**.
- **Bedrock shows no models**: make sure model access is enabled in that region and the key's IAM permissions allow `bedrock:ListFoundationModels`, `bedrock:ListInferenceProfiles` and `bedrock:InvokeModel`.
- **Very large PRs**: only the first ~120k characters of the diff are sent; the result notes when this happens.

## 📄 License

MIT. See [LICENSE](LICENSE).

## 📞 Support

- **Issues**: [GitHub Issues](https://github.com/AiyushKumar07/ai-pr-extension/issues)
- **Discussions**: [GitHub Discussions](https://github.com/AiyushKumar07/ai-pr-extension/discussions)
- **Email**: aiyushkanojia@gmail.com

## 📅 Changelog

### v2.0.0

- 🔄 **Dynamic model lists**: models are fetched from each provider when a key is added, cached in the browser, and refreshed automatically.
- 🟣 **Claude (Anthropic)** and 🟠 **Amazon Bedrock** providers.
- ✍️ **Write / Rewrite pills** for the title and description on GitHub, with progress, Cancel and Undo in the field footer.
- 🎨 **Redesigned popup**: GitHub-native dark and light themes, Write / Keys / Templates tabs, a live diff summary, a searchable model picker, chip-based template editor, and Cancel while writing. No browser dialogs.
- 🔒 **Security overhaul**: requests moved to the background worker, keys encrypted at rest and write-only, sender-checked messaging, strict CSP, optional host permissions, Gemini key in a header, OpenAI `store: false`.
- 🧠 OpenAI now uses the Responses API, so `-pro` and reasoning models work.
- 🐛 Works after GitHub's in-app navigation to the compare page; non-English text is no longer stripped from prompts.

### v1.7.0

- 💬 **Intent-Aware PR Generation (Always On)** - Core feature that always reads commit messages
- 🧠 **Intent-Based Analysis** - AI understands WHY changes were made, not just WHAT changed
- 🔄 **Smart Context Parsing** - Extracts commit titles, bodies, and authors automatically
- 📝 **Enhanced Prompts** - AI instructions optimized to leverage commit message context
- 🎯 **Superior PR Quality** - Generates contextual, meaningful PR descriptions by default
- 🚀 **Streamlined UX** - No toggles, no configuration - just works out of the box
- 📖 **Updated Documentation** - Comprehensive guide with best practices for commit messages

### v1.6.0

- ✨ **New Typography System** - Replaced Inter font with modern Outfit and Sora fonts
- 🎨 **Enhanced Visual Design** - Improved section header centering and overall layout
- 🔍 **Prominent Defaults Display** - Special highlighting for default values that are always included
- 🎯 **Better Visual Hierarchy** - Improved spacing, shadows, and interactive elements
- 📱 **Responsive Improvements** - Better mobile and desktop experience
- 🎨 **Modern UI Elements** - Enhanced buttons, inputs, and section styling
- ⚙️ **Advanced Custom Values** - Enhanced custom prompt properties with better validation and UI
- 🔑 **Improved Key Management** - Individual delete buttons and enhanced security features
- 📋 **Built-in Section Support** - Automatic inclusion of relevant PR sections

### v1.5.0

- 🗑️ Added delete functionality for API keys
- ✨ Individual delete buttons for OpenAI and Gemini keys
- 🔒 Enhanced security with confirmation dialogs
- 🎨 Improved key management UI with better layout
- 📝 Updated documentation for key deletion feature
- 🐛 Fixed key management workflow

### v1.4.0

- 🧹 Removed all Gemini preview/experimental models for better stability
- ✨ Focused on production-ready Gemini models only
- 🔧 Updated content script to support stable model variants
- 📝 Updated documentation to reflect current stable model selection
- 🎯 Improved reliability by removing experimental features
- 🐛 Fixed model mapping for stable Gemini models

### v1.3.0

- ✨ Added comprehensive support for all Gemini 2.5, 2.0, and 1.5 models
- 🔄 Enhanced model organization with version-based grouping
- 📝 Updated documentation with detailed model descriptions
- 🎯 Improved model selection UI with better categorization
- 🔧 Updated content script to support all new Gemini model variants
- 🐛 Fixed model mapping for new Gemini models

### v1.2.0

- ✨ Added support for Google Gemini models
- 🔄 Implemented provider switching between OpenAI and Gemini
- 🔑 Enhanced API key management for multiple providers
- 🎨 Improved UI with visual provider indicators
- 📝 Updated documentation for dual provider support
- 🐛 Fixed key validation and error handling

### v1.1.0

- ✨ Added support for multiple OpenAI models
- 🎨 Implemented dark/light theme switching
- 🔒 Improved API key security
- 🐛 Fixed various UI bugs
- 📱 Enhanced responsive design

### v1.0.0

- 🎉 Initial release
- ✨ Basic PR generation functionality
- 🔑 API key management
- 🎨 Modern UI design

---

**Made with ❤️ by [Aiyush Kumar]**

If you find this extension helpful, please consider giving it a ⭐ on GitHub!
