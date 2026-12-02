import { ClientConfig } from './ClientConfig';
import { PageTranslationContext } from './PageTranslationContext';
import { requestHandlers } from './requestHandlers';

export class ContentScript {
	public static async main() {
		const config = new ClientConfig();
		const contentscript = new ContentScript(config);

		await contentscript.start();
	}

	private readonly config: ClientConfig;
	constructor(config: ClientConfig) {
		this.config = config;
	}

	private pageTranslationContext: PageTranslationContext | null = null;
	public async start() {
		// Skip for already started instances
		if (this.pageTranslationContext !== null) return;

		const $config = await this.config.getStore();

		const pageTranslationContext = new PageTranslationContext($config);
		this.pageTranslationContext = pageTranslationContext;

		await pageTranslationContext.start();

		requestHandlers.forEach((factory) => {
			factory({
				$config,
				pageTranslationContext,
			});
		});

		this.startDolaAiStudioBridge(pageTranslationContext);
	}

	private startDolaAiStudioBridge(pageTranslationContext: PageTranslationContext) {
		const commandEvent = 'dola-ai-translate-command';
		const resultEvent = 'dola-ai-translate-result';
		const wait = (milliseconds: number) => new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds));
		let savedTranslateAttribute: string | null = null;
		let savedTranslateAttributeCaptured = false;
		let commandRunning = false;
		window.addEventListener(commandEvent, () => {
			const root = document.documentElement;
			const requestId = root.getAttribute('data-dola-translate-request') ?? '';
			const action = root.getAttribute('data-dola-translate-action') ?? '';
			const ownsCommand = !commandRunning;
			void (async () => {
				let translator: ReturnType<PageTranslationContext['getDOMTranslator']> = null;
				let status: ReturnType<NonNullable<typeof translator>['getStatus']> | null = null;
				try {
					if (!ownsCommand) throw new Error('翻译命令正在执行，请稍候');
					commandRunning = true;
					translator = pageTranslationContext.getDOMTranslator();
					if (translator === null) throw new Error('DOM translator is not ready');

					if (action === 'translate') {
						// Migoo marks the whole document translate="no". Remove only this page-level opt-out
						// while translation is active so Linguist can process the app DOM and later additions.
						const translateAttribute = root.getAttribute('translate');
						if (!savedTranslateAttributeCaptured && translateAttribute?.toLowerCase() === 'no') {
							savedTranslateAttribute = translateAttribute;
							savedTranslateAttributeCaptured = true;
							root.removeAttribute('translate');
						}
						if (!translator.getStatus().isTranslated) translator.translate({ from: 'auto', to: 'zh' });

						const startedAt = Date.now();
						const deadline = startedAt + 30000;
						let stableSince = startedAt;
						let observedWork = false;
						while (Date.now() < deadline) {
							await wait(100);
							status = translator.getStatus();
							const counters = status.counters;
							const pending = Number(counters?.pending ?? 0);
							const resolved = Number(counters?.resolved ?? 0);
							const rejected = Number(counters?.rejected ?? 0);
							if (pending > 0 || resolved > 0 || rejected > 0) observedWork = true;
							if (pending > 0) stableSince = Date.now();
							if (Date.now() - stableSince >= 300 && (observedWork || Date.now() - startedAt >= 500)) break;
						}
						status = translator.getStatus();
						const counters = status.counters;
						const pending = Number(counters?.pending ?? 0);
						const resolved = Number(counters?.resolved ?? 0);
						const rejected = Number(counters?.rejected ?? 0);
						if (pending > 0) throw new Error(`翻译任务超时，仍有 ${pending} 项待处理`);
						if (rejected > 0 && resolved === 0) throw new Error(`翻译请求失败（${rejected} 项）`);
						if (!status.isTranslated) throw new Error('翻译器未进入运行状态');
					} else if (action === 'restore') {
						if (translator.getStatus().isTranslated) translator.stopTranslate();
						if (savedTranslateAttributeCaptured) {
							if (savedTranslateAttribute === null) root.removeAttribute('translate');
							else root.setAttribute('translate', savedTranslateAttribute);
							savedTranslateAttribute = null;
							savedTranslateAttributeCaptured = false;
						}
					} else {
						throw new Error('Unknown translation action');
					}

					status = translator.getStatus();
					root.setAttribute('data-dola-translate-result', JSON.stringify({ requestId, ok: true, completed: true, isTranslated: status.isTranslated, counters: status.counters }));
				} catch (error) {
					status = translator?.getStatus() ?? null;
					root.setAttribute('data-dola-translate-result', JSON.stringify({ requestId, ok: false, completed: false, isTranslated: status?.isTranslated ?? false, counters: status?.counters ?? { resolved: 0, rejected: 0, pending: 0 }, error: error instanceof Error ? error.message : String(error) }));
				} finally {
					if (ownsCommand) commandRunning = false;
					window.dispatchEvent(new Event(resultEvent));
				}
			})();
		});
	}
}
