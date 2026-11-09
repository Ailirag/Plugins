/**
 * Balance dock: the account wallet balance and the money the current Session
 * has spent, drawn as one line under the composer.
 *
 * Both figures are read where they already exist:
 *   - the balance comes from the account Remote (`getBalance`), the same call
 *     the account settings page makes;
 *   - the Session's tokens come from the `tokenUsage` Session projection, whose
 *     wire view is the whole-log total of the four billing buckets.
 *
 * `tokenUsage` reports tokens, not money. When the session runs on a DeepSeek
 * model the spend is derived from the official DeepSeek list prices below, and
 * the wallet line is shown beside it; on any other provider both money figures
 * are withheld — guessing another provider's rates would be wrong, and the
 * DeepSeek wallet does not pay for those tokens. There the line deliberately
 * shows the token count only, and the wallet line is not rendered at all.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-balance-dock',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Slot and entry identity: a fresh id adds a line beside the shipped stats. */
    const SLOT = 'conversation.composer.dock';
    const ENTRY_ID = 'balance-dock';
    const ENTRY_ORDER = 2;
    const STYLE_ID = '@local/dsh-balance-dock/BalanceDock.css';
    const LOCALE_NS = 'balanceDock';

    /** Used only when the page carries no boot graph at all. */
    const FALLBACK_CLIENT_VERSION = '1.0.0';

    /** Host route serving the coding plan's credit usage; same string in index.js. */
    const PLAN_ROUTE = '/balance-dock/plan-usage';

    /**
     * The page's own release version, which the account Remote forwards to
     * Platform as `x-client-version`. The boot graph publishes the running
     * Harness release; this bundle's own version must never stand in for it.
     */
    function clientVersion() {
      const version = globalThis.__DSH_BOOT__?.release?.version;
      return typeof version === 'string' && version !== '' ? version : FALLBACK_CLIENT_VERSION;
    }

    /** Wallet refresh cadence, and the floor between two balance reads. */
    const REFRESH_MS = 60000;
    const MIN_REFRESH_MS = 10000;

    /** Beijing time offset, which owns DeepSeek's peak-hour windows. */
    const BEIJING_OFFSET_MS = 8 * 3600000;

    /** The Session's spend is always shown in this currency. */
    const SPEND_CURRENCY = 'USD';

    /** Glyph per currency code; an unknown code falls back to the code itself. */
    const CURRENCY_SYMBOL = { CNY: '¥', USD: '$' };

    /**
     * Official DeepSeek list prices in USD per one million tokens, at peak
     * hours. Off-peak (idle) prices are half of these. `cacheWrite` follows the
     * cache-miss rate because a written cache token is billed as fresh input.
     */
    const PEAK_PRICES = {
      'deepseek-flash': { cacheHit: 0.006, cacheMiss: 0.3, cacheWrite: 0.3, output: 1.2 },
      'deepseek-v4-pro': { cacheHit: 0.044, cacheMiss: 1.32, cacheWrite: 1.32, output: 3.96 },
    };

    /** Prices assumed for a DeepSeek-routed model missing from the table above. */
    const FALLBACK_MODEL = 'deepseek-flash';

    /** Provider prefixes whose tokens are billed from the DeepSeek wallet. */
    const DEEPSEEK_PROVIDERS = ['deepseek-account', 'deepseek-api-key', 'deepseek'];

    /** @param {string | undefined} provider - route provider. @returns {boolean} whether DeepSeek prices apply. */
    function isDeepSeek(provider) {
      if (provider === undefined || provider === null) return false;
      return DEEPSEEK_PROVIDERS.some((prefix) => provider === prefix || provider.startsWith(`${prefix}-`));
    }

    // #region reading the clock

    /**
     * Wall time in Beijing, which decides the rate band.
     * @param now - the moment to place.
     * @returns a Date whose UTC fields read as Beijing wall time. The shift is
     * applied to the UTC epoch directly; mixing in the local zone offset would
     * place Beijing relative to the viewer's wall clock instead.
     */
    function beijingTime(now) {
      return new Date(now.getTime() + BEIJING_OFFSET_MS);
    }

    /**
     * Whether the moment bills at peak rates: Monday to Friday, 09:00-12:00 and
     * 14:00-18:00 Beijing time (01:00-04:00 and 06:00-10:00 UTC). Chinese public
     * holidays are not modelled.
     * @param now - the moment to classify.
     * @returns true for a peak moment.
     */
    function isPeakTime(now) {
      const local = beijingTime(now);
      const day = local.getUTCDay();
      if (day === 0 || day === 6) return false;
      const hour = local.getUTCHours();
      return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
    }
    // #endregion

    // #region money

    /**
     * Rates for one DeepSeek model at one moment.
     * @param {string} model - provider-owned model id.
     * @param {Date} now - the moment to price at.
     * @returns {object} rates per one million tokens plus the band they belong to.
     */
    function ratesFor(model, now) {
      const known = Object.prototype.hasOwnProperty.call(PEAK_PRICES, model);
      const peak = PEAK_PRICES[known ? model : FALLBACK_MODEL];
      const factor = isPeakTime(now) ? 1 : 0.5;
      return {
        model: known ? model : FALLBACK_MODEL,
        known,
        peak: factor === 1,
        cacheHit: peak.cacheHit * factor,
        cacheMiss: peak.cacheMiss * factor,
        cacheWrite: peak.cacheWrite * factor,
        output: peak.output * factor,
      };
    }

    /**
     * Money one token total costs at the supplied rates.
     * @param usage - the `tokenUsage` projection value.
     * @param rates - rates per one million tokens.
     * @returns the cost in the rates' currency.
     */
    function spendOf(usage, rates) {
      if (usage === undefined || usage === null) return 0;
      return (
        (usage.uncachedInputTokens * rates.cacheMiss +
          usage.cacheReadTokens * rates.cacheHit +
          usage.cacheWriteTokens * rates.cacheWrite +
          usage.outputTokens * rates.output) /
        1e6
      );
    }

    /**
     * Render an amount with the currency glyph of its wallet.
     * @param amount - non-negative amount.
     * @param currency - ISO currency of the amount.
     * @returns display text.
     */
    function formatMoney(amount, currency) {
      const symbol = CURRENCY_SYMBOL[currency] ?? (currency === undefined ? '' : `${currency} `);
      const value = Number.isFinite(amount) ? amount : 0;
      if (value >= 1) return `${symbol}${value.toFixed(2)}`;
      if (value >= 0.001) return `${symbol}${value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`;
      if (value === 0) return `${symbol}0.00`;
      return `${symbol}${value.toFixed(6)}`;
    }

    /**
     * Compact token count for a dense line.
     * @param value - token count.
     * @returns display text.
     */
    function formatTokens(value) {
      const count = Number.isFinite(value) ? value : 0;
      if (count < 1000) return String(count);
      if (count < 1e6) return `${(count / 1e3).toFixed(count < 1e4 ? 1 : 0)}K`;
      return `${(count / 1e6).toFixed(1)}M`;
    }
    // #endregion

    // #region styles

    /**
     * The dock's reading style, mirroring the shipped statistics pills: the same
     * font role, the same tabular numerals, the same separator.
     */
    const CSS = [
      '.dshbd_anchor{min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex;align-items:center}',
      '.dshbd_pill{box-sizing:border-box;border-radius:var(--dsw-radius-sm,6px);max-width:100%;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;background:0 0;border:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex}',
      '.dshbd_pill svg{flex:none;width:14px;height:14px}',
      '.dshbd_label{text-overflow:ellipsis;min-width:0;overflow:hidden}',
      '.dshbd_value{color:var(--dsw-alias-label-secondary)}',
      '.dshbd_sep{color:var(--dsw-alias-separator-primary,var(--dsw-alias-border-l1));margin:0 6px}',
      // Hover card: a fixed overlay portaled to the document body, because the
      // docked composer clips fixed children; native titles never show here.
      '.dshbd_card{position:fixed;z-index:60;display:none;flex-direction:column;gap:8px;box-sizing:border-box;min-width:250px;padding:10px 12px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-base,#fff));border:1px solid var(--dsw-alias-border-l1);box-shadow:0 8px 24px rgba(0,0,0,.16);color:var(--dsw-alias-label-primary);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:1.45;pointer-events:none}',
      '.dshbd_card.open{display:flex}',
      '.dshbd_cardTitle{font-weight:600;white-space:nowrap}',
      '.dshbd_cardRow{display:flex;align-items:center;gap:8px;white-space:nowrap}',
      '.dshbd_cardLabel{color:var(--dsw-alias-label-secondary);min-width:42px;flex:none}',
      '.dshbd_bar{flex:1;height:6px;min-width:80px;border-radius:3px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));overflow:hidden}',
      '.dshbd_barFill{height:100%;border-radius:3px;background:var(--dsw-alias-brand-primary)}',
      '.dshbd_cardPct{min-width:36px;text-align:right;font-variant-numeric:tabular-nums}',
      '.dshbd_cardNums{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.dshbd_cardFoot{color:var(--dsw-alias-label-secondary)}',
      '.dshbd_cardText{white-space:pre-line}',
    ].join('');

    /**
     * Add the entry's stylesheet once per document.
     * @returns the disposer that removes it.
     */
    function insertStyles() {
      if (typeof document === 'undefined') return () => {};
      const selector = `style[data-plugin-css="${STYLE_ID}"]`;
      if (document.querySelector(selector) !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.plugin = '@local/dsh-balance-dock';
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => {
        tag.remove();
      };
    }
    // #endregion

    /** The wallet glyph: a stack of coins, inheriting the pill's text colour. */
    function WalletIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('ellipse', {
          cx: 8,
          cy: 4.6,
          rx: 5.4,
          ry: 2.5,
          stroke: 'currentColor',
          strokeWidth: 1.2,
        }),
        h('path', {
          d: 'M2.6 4.6v6.2c0 1.38 2.42 2.5 5.4 2.5s5.4-1.12 5.4-2.5V4.6',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M2.6 7.7c0 1.38 2.42 2.5 5.4 2.5s5.4-1.12 5.4-2.5',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinejoin: 'round',
          opacity: 0.55,
        }),
      );
    }

    /** The one hover card currently in the document, if any. */
    let openCardElement = undefined;

    /** The anchor rectangle the open card belongs to. */
    let openCardAnchor = undefined;

    /** Auto-dismiss timer: the card never outlives it. */
    let openCardTimer = undefined;

    /** Cursor watcher that closes the card once the pointer leaves the anchor. */
    let cardCursorWatch = undefined;

    /**
     * Remove the hover card, wherever it is, and release its watchers.
     */
    function closeDockCard() {
      openCardElement?.remove();
      openCardElement = undefined;
      openCardAnchor = undefined;
      if (openCardTimer !== undefined) {
        clearTimeout(openCardTimer);
        openCardTimer = undefined;
      }
      if (cardCursorWatch !== undefined) {
        document.removeEventListener('mousemove', cardCursorWatch);
        cardCursorWatch = undefined;
      }
    }

    /**
     * Close the card when the cursor has left the anchor's rectangle. Re-render
     * churn can replace the pill under the cursor, so a missing mouseleave must
     * never pin the card to the screen.
     * @param event - the document mousemove.
     */
    function watchCardCursor(event) {
      if (openCardElement === undefined) return;
      const rect = openCardAnchor;
      if (rect === undefined) return;
      const slack = 12;
      const inside =
        event.clientX >= rect.left - slack &&
        event.clientX <= rect.right + slack &&
        event.clientY >= rect.top - slack &&
        event.clientY <= rect.bottom + slack;
      if (!inside) closeDockCard();
    }

    /**
     * Create one element with a class and optional text.
     * @param tag - HTML tag name.
     * @param className - class for the card's stylesheet.
     * @param text - text content.
     * @returns the element.
     */
    function cardEl(tag, className, text) {
      const node = document.createElement(tag);
      if (className !== undefined) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    /**
     * Show the hover card above one anchor. The card is appended to
     * `document.body` so no dock ancestor can clip it, clamped into the
     * viewport, and dismissed by timeout, cursor travel, scroll, or leave.
     * @param anchor - the pill the card belongs to.
     * @param build - receives the card element to fill.
     */
    function openDockCard(anchor, build) {
      closeDockCard();
      const card = cardEl('div', 'dshbd_card open');
      build(card);
      document.body.appendChild(card);
      const rect = anchor.getBoundingClientRect();
      card.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 8)}px`;
      const half = card.offsetWidth / 2;
      const left = Math.min(
        Math.max(8, rect.left + rect.width / 2 - half),
        window.innerWidth - card.offsetWidth - 8,
      );
      card.style.left = `${Math.max(8, left)}px`;
      openCardElement = card;
      openCardAnchor = rect;
      openCardTimer = setTimeout(closeDockCard, 10000);
      document.addEventListener('mousemove', watchCardCursor);
      window.addEventListener('scroll', closeDockCard, { capture: true, passive: true, once: true });
      window.addEventListener('blur', closeDockCard, { once: true });
    }

    /**
     * One progress row of the plan card: label, bar, percentage, raw numbers.
     * @param labelText - window label.
     * @param percentage - 0-100 usage share.
     * @param used - credits spent in the window.
     * @param limit - credits the window allows.
     * @returns the row element.
     */
    function planCardRow(labelText, percentage, used, limit) {
      const row = cardEl('div', 'dshbd_cardRow');
      row.appendChild(cardEl('span', 'dshbd_cardLabel', labelText));
      const bar = cardEl('div', 'dshbd_bar');
      const fill = cardEl('div', 'dshbd_barFill');
      fill.style.width = `${Math.min(100, Math.max(0, percentage))}%`;
      bar.appendChild(fill);
      row.appendChild(bar);
      row.appendChild(cardEl('span', 'dshbd_cardPct', `${percentage}%`));
      row.appendChild(cardEl('span', 'dshbd_cardNums', `${formatTokens(used ?? 0)} / ${formatTokens(limit ?? 0)}`));
      return row;
    }

    /**
     * The dock line. On a DeepSeek route it reads wallet balance (refreshed on
     * mount, on a slow timer, and after each settled step) and the money the
     * session has spent; on any other route only the token count is rendered.
     * The spend follows the projection, so it updates live.
     * @param props - slot standard props plus this entry's injected face.
     * @returns the reading, or null when there is nothing to read yet.
     */
    function BalanceDock({ useProjection, readBalance, readPlanUsage, t }) {
      const usage = useProjection('tokenUsage');
      const selection = useProjection('modelSelection');
      const [wallet, setWallet] = React.useState({ status: 'loading' });
      const [plan, setPlan] = React.useState({ status: 'idle' });

      // The route that applies is the one chosen now: `next` already folds the
      // pending selection over the last used one, so a switch in the picker
      // flips the line immediately, before the next message settles.
      const route = selection?.next ?? selection?.lastUsed ?? undefined;
      // Spend in money only makes sense while DeepSeek pays for the tokens.
      const deepseek = isDeepSeek(route?.provider);
      const lastReadAt = React.useRef(0);

      const refresh = React.useCallback(() => {
        const now = Date.now();
        if (now - lastReadAt.current < MIN_REFRESH_MS) return;
        lastReadAt.current = now;
        readBalance().then(
          (value) => setWallet(value),
          (error) => setWallet({ status: 'error', detail: errorText(error) }),
        );
      }, [readBalance]);

      React.useEffect(() => {
        let live = true;
        const run = () => {
          if (!live) return;
          refresh();
        };
        run();
        const timer = setInterval(run, REFRESH_MS);
        return () => {
          live = false;
          clearInterval(timer);
        };
      }, [refresh]);

      // A settled step is the moment the wallet may have moved.
      React.useEffect(() => {
        refresh();
      }, [refresh, usage]);

      // The plan reading only matters while DeepSeek is not paying; polling it
      // there keeps the line ready the moment the route switches away.
      React.useEffect(() => {
        if (deepseek) return undefined;
        let live = true;
        const tick = () => {
          readPlanUsage().then((value) => {
            if (live) setPlan(value);
          });
        };
        tick();
        const timer = setInterval(tick, REFRESH_MS);
        return () => {
          live = false;
          clearInterval(timer);
        };
      }, [deepseek, readPlanUsage]);

      const rates = React.useMemo(
        () => (deepseek ? ratesFor(route?.model, new Date()) : null),
        [deepseek, route?.model],
      );
      const spend = React.useMemo(() => (rates === null ? null : spendOf(usage, rates)), [usage, rates]);

      const total = usage === undefined
        ? 0
        : usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;

      const walletCurrency = wallet.currency ?? 'CNY';
      const balanceState =
        wallet.status === 'ready'
          ? { text: formatMoney(wallet.amount, walletCurrency), ready: true }
          : wallet.status === 'signed-out'
            ? { text: t('balanceSignedOut'), ready: false }
            : wallet.status === 'loading'
              ? { text: '…', ready: false }
              : { text: t('balanceUnavailable'), ready: false };

      // On a provider the wallet does not bill, the line becomes the coding
      // plan's credit usage. Without a readable plan it degrades to the token
      // count with the reason in the hover card — the dock never goes fully
      // blank on a third-party route, and never guesses foreign prices.
      if (!deepseek) {
        if (plan.status !== 'ready' || plan.fiveHour === undefined) {
          const fallbackLines = [t('tipForeign')];
          if (typeof plan.reason === 'string' && plan.reason !== '') {
            fallbackLines.push(t('tipPlanUnavailable', { reason: plan.reason }));
          }
          if (total > 0) {
            fallbackLines.push(
              t('tipTokens', {
                input: formatTokens(usage.uncachedInputTokens),
                cached: formatTokens(usage.cacheReadTokens),
                output: formatTokens(usage.outputTokens),
              }),
            );
          }
          return h(
            'span',
            { className: 'dshbd_anchor', 'data-composer-stat': ENTRY_ID },
            h(
              'span',
              {
                className: 'dshbd_pill',
                onMouseEnter: (event) => {
                  openDockCard(event.currentTarget, (card) => {
                    card.appendChild(cardEl('div', 'dshbd_cardText', fallbackLines.join('\n')));
                  });
                },
                onMouseLeave: closeDockCard,
              },
              h('span', { className: 'dshbd_label' }, t('sessionLabel')),
              h('span', { className: 'dshbd_value' }, formatTokens(total)),
            ),
          );
        }
        const reset = plan.fiveHour.resetAt === undefined
          ? undefined
          : new Date(plan.fiveHour.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const rawLevel = typeof plan.plan === 'string' ? plan.plan : '';
        const level = rawLevel === ''
          ? ''
          : `${rawLevel.charAt(0).toUpperCase()}${rawLevel.slice(1)} · `;
        return h(
          'span',
          { className: 'dshbd_anchor', 'data-composer-stat': ENTRY_ID },
          h(
            'span',
            {
              className: 'dshbd_pill',
              onMouseEnter: (event) => {
                openDockCard(event.currentTarget, (card) => {
                  if (rawLevel !== '') {
                    card.appendChild(cardEl('div', 'dshbd_cardTitle', t('tipPlanTitle', { plan: rawLevel.toUpperCase() })));
                  }
                  card.appendChild(planCardRow(t('planCard5h'), plan.fiveHour.percentage, plan.fiveHour.used, plan.fiveHour.limit));
                  if (plan.weekly !== undefined) {
                    card.appendChild(planCardRow(t('planCardWeek'), plan.weekly.percentage, plan.weekly.used, plan.weekly.limit));
                  }
                  if (reset !== undefined) {
                    card.appendChild(cardEl('div', 'dshbd_cardFoot', `⟳ ${t('tipPlanReset', { time: reset })}`));
                  }
                });
              },
              onMouseLeave: closeDockCard,
            },
            h(WalletIcon, null),
            h('span', { className: 'dshbd_label' }, t('planLabel')),
            h('span', { className: 'dshbd_value' }, `${level}${plan.fiveHour.percentage}%`),
          ),
        );
      }
      if (total === 0 && !balanceState.ready) return null;

      const lines = [];
      if (deepseek) {
        if (wallet.status === 'ready') {
          lines.push(t('tipBalance', { amount: formatMoney(wallet.amount, walletCurrency) }));
          if (wallet.bonus > 0) lines.push(t('tipBonus', { amount: formatMoney(wallet.bonus, walletCurrency) }));
        } else if (wallet.status === 'signed-out') {
          lines.push(t('tipSignedOut'));
        } else if (wallet.status === 'error') {
          lines.push(t('tipUnavailable'));
          if (wallet.detail) lines.push(t('tipDetail', { detail: wallet.detail }));
        } else if (wallet.status !== 'loading') {
          lines.push(t('tipUnavailable'));
        }
      }
      if (total > 0) {
        lines.push(t('tipSpend', { amount: `≈${formatMoney(spend, SPEND_CURRENCY)}` }));
        lines.push(
          t('tipModel', {
            model: rates.known ? rates.model : t('tipUnknownModel', { model: rates.model }),
            rate: rates.peak ? t('ratePeak') : t('rateIdle'),
          }),
        );
        lines.push(t('tipNote'));
        lines.push(
          t('tipTokens', {
            input: formatTokens(usage.uncachedInputTokens),
            cached: formatTokens(usage.cacheReadTokens),
            output: formatTokens(usage.outputTokens),
          }),
        );
      }

      return h(
        'span',
        { className: 'dshbd_anchor', 'data-composer-stat': ENTRY_ID },
        // The wallet reading and its separator exist only while DeepSeek pays.
        deepseek
          ? h(
              'span',
              {
                className: 'dshbd_pill',
                onMouseEnter: (event) => {
                  if (lines.length === 0) return;
                  openDockCard(event.currentTarget, (card) => {
                    card.appendChild(cardEl('div', 'dshbd_cardText', lines.join('\n')));
                  });
                },
                onMouseLeave: closeDockCard,
              },
              h(WalletIcon, null),
              h('span', { className: 'dshbd_label' }, t('balanceLabel')),
              h('span', { className: 'dshbd_value' }, balanceState.text),
            )
          : null,
        deepseek ? h('span', { className: 'dshbd_sep', 'aria-hidden': true }, '·') : null,
        h(
          'span',
          {
            className: 'dshbd_pill',
            onMouseEnter: (event) => {
              if (lines.length === 0) return;
              openDockCard(event.currentTarget, (card) => {
                card.appendChild(cardEl('div', 'dshbd_cardText', lines.join('\n')));
              });
            },
            onMouseLeave: closeDockCard,
          },
          h('span', { className: 'dshbd_label' }, t('sessionLabel')),
          h(
            'span',
            { className: 'dshbd_value' },
            `≈${formatMoney(total > 0 ? spend : 0, SPEND_CURRENCY)}`,
          ),
        ),
      );
    }

    /**
     * One short line naming a failure, for the tooltip.
     * @param error - whatever the read threw.
     * @returns the message, or a generic marker.
     */
    function errorText(error) {
      if (error === undefined || error === null) return '';
      if (typeof error === 'string') return error;
      const code = error.code ?? error.name;
      const message = error.message ?? String(error);
      if (code !== undefined && message !== undefined) return `${code}: ${message}`;
      return String(message ?? code ?? '');
    }

    const DICTIONARIES = {
      en: {
        balanceLabel: 'Balance',
        sessionLabel: 'Session',
        balanceSignedOut: 'Not signed in',
        balanceUnavailable: 'Unavailable',
        tipBalance: 'DeepSeek wallet balance: {amount}',
        tipBonus: 'Bonus wallet: {amount}',
        tipSignedOut: 'Not signed in, so the balance cannot be read.',
        tipUnavailable: 'The balance is unavailable right now.',
        tipDetail: 'Reason: {detail}',
        tipSpend: 'Spent in this session: {amount}',
        tipForeign: 'This session runs on a third-party model, so no wallet money is spent; the count is tokens.',
        tipModel: 'Model: {model} ({rate})',
        tipUnknownModel: '{model}, Flash prices assumed',
        tipTokens: 'Tokens: input {input} · cached {cached} · output {output}',
        tipNote: 'Estimate at official DeepSeek USD list prices per 1M tokens; off-peak costs half.',
        ratePeak: 'peak rate',
        rateIdle: 'off-peak rate',
        planLabel: 'Plan',
        tipPlanTitle: 'GLM Coding Plan · {plan}',
        tipPlanUnavailable: 'Coding plan usage unavailable: {reason}',
        planCard5h: '5h',
        planCardWeek: 'Week',
        tipPlanReset: 'Resets at {time}',
      },
      ru: {
        balanceLabel: 'Баланс',
        sessionLabel: 'Сессия',
        balanceSignedOut: 'Нет входа',
        balanceUnavailable: 'Недоступно',
        tipBalance: 'Баланс кошелька DeepSeek: {amount}',
        tipBonus: 'Бонусный счёт: {amount}',
        tipSignedOut: 'Вход не выполнен, баланс недоступен.',
        tipUnavailable: 'Баланс сейчас недоступен.',
        tipDetail: 'Причина: {detail}',
        tipSpend: 'Потрачено в этой сессии: {amount}',
        tipForeign: 'Сессия работает на сторонней модели: деньги кошелька не тратятся, показаны токены.',
        tipModel: 'Модель: {model} ({rate})',
        tipUnknownModel: '{model}, приняты цены Flash',
        tipTokens: 'Токены: вход {input} · кэш {cached} · выход {output}',
        tipNote: 'Оценка по официальным ценам DeepSeek в долларах за 1 млн токенов; в льготные часы вдвое дешевле.',
        ratePeak: 'пиковый тариф',
        rateIdle: 'льготный тариф',
        planLabel: 'Подписка',
        tipPlanTitle: 'GLM Coding Plan · {plan}',
        tipPlanUnavailable: 'Использование подписки недоступно: {reason}',
        planCard5h: '5 ч',
        planCardWeek: 'неделя',
        tipPlanReset: 'Обновится в {time}',
      },
      zh: {
        balanceLabel: '余额',
        sessionLabel: '会话',
        balanceSignedOut: '未登录',
        balanceUnavailable: '不可用',
        tipBalance: 'DeepSeek 钱包余额：{amount}',
        tipBonus: '赠送余额：{amount}',
        tipSignedOut: '尚未登录，无法读取余额。',
        tipUnavailable: '暂时无法读取余额。',
        tipDetail: '原因：{detail}',
        tipSpend: '本次会话已花费：{amount}',
        tipForeign: '本会话使用第三方模型：不消耗钱包余额，此处显示的是 token 数。',
        tipModel: '模型：{model}（{rate}）',
        tipUnknownModel: '{model}，按 Flash 价格估算',
        tipTokens: 'Token：输入 {input} · 缓存 {cached} · 输出 {output}',
        tipNote: '按 DeepSeek 官方美元价格估算（每百万 token）；空闲时段价格减半。',
        ratePeak: '高峰价',
        rateIdle: '空闲价',
        planLabel: '订阅',
        tipPlanTitle: 'GLM Coding Plan · {plan}',
        tipPlanUnavailable: '无法读取订阅用量：{reason}',
        planCard5h: '5小时',
        planCardWeek: '本周',
        tipPlanReset: '{time} 重置',
      },
    };

    /** Shipped languages without their own copy read English. */
    const LOCALES = ['en', 'ru', 'zh', 'ja', 'es', 'fr', 'de', 'pt'];

    return {
      // Waiting for `remote.account` keeps the wallet call off a race: the
      // namespace service exists before this plugin activates.
      inject: ['slots', 'locale', 'remote', 'remote.account'],
      apply(ctx) {
        const dictionaries = {};
        for (const locale of LOCALES) dictionaries[locale] = DICTIONARIES[locale] ?? DICTIONARIES.en;
        ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'balance dock: dictionaries');

        /**
         * Read the wallet once. Never throws: every outcome becomes a status the
         * line can render, so one failed call cannot blank the entry.
         * @returns the wallet outcome.
         */
        const readBalance = async () => {
          const account = ctx.remote?.account;
          if (account === undefined || typeof account.getBalance !== 'function') {
            return { status: 'unavailable' };
          }

          /**
           * Distinguish "signed out" from "the balance query failed", so the line
           * says the truth when Platform refuses a wallet read.
           * @returns true when the account has no stored grant.
           */
          const signedOut = async () => {
            try {
              if (typeof account.getState !== 'function') return false;
              const view = await account.getState();
              return view?.ok === true && view.value?.status === 'signed-out';
            } catch {
              return false;
            }
          };

          const metadata = {
            version: clientVersion(),
            locale: String(ctx.locale.getSnapshot().active ?? 'en'),
            timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
          };
          try {
            const result = await account.getBalance(metadata);
            if (result === undefined || result === null) {
              if (await signedOut()) return { status: 'signed-out' };
              return { status: 'error', detail: 'no result' };
            }
            if (result.ok !== true) {
              const detail = errorText(result.error) || 'refused';
              if (await signedOut()) return { status: 'signed-out' };
              return { status: 'error', detail };
            }
            const value = result.value;
            if (value === null || value === undefined) return { status: 'signed-out' };
            if (value.status !== 'ready') {
              if (await signedOut()) return { status: 'signed-out' };
              return { status: 'error', detail: 'balance query failed' };
            }
            const wallets = Array.isArray(value.value) ? value.value : [];
            const bonusWallets = Array.isArray(value.bonusWallets) ? value.bonusWallets : [];
            const primary = wallets[0];
            const amount = primary === undefined ? 0 : Number.parseFloat(primary.balance);
            const bonus = bonusWallets
              .filter((entry) => primary === undefined || entry.currency === primary.currency)
              .reduce((sum, entry) => sum + (Number.parseFloat(entry.balance) || 0), 0);
            return {
              status: 'ready',
              currency: primary?.currency ?? 'CNY',
              amount: Number.isFinite(amount) ? amount : 0,
              bonus: Number.isFinite(bonus) ? bonus : 0,
            };
          } catch (error) {
            return { status: 'error', detail: errorText(error) };
          }
        };

        ctx.effect(() => insertStyles(), 'balance dock: styles');

        /**
         * Read the coding-plan usage once through the Host route. Never throws:
         * every outcome becomes a status the line can render or quietly hide.
         * @returns the plan outcome.
         */
        const readPlanUsage = async () => {
          try {
            const response = await fetch(PLAN_ROUTE, { headers: { accept: 'application/json' } });
            if (!response.ok) return { status: 'unavailable' };
            const body = await response.json();
            if (body?.ok !== true || body?.fiveHour === undefined) {
              return { status: 'unavailable', reason: typeof body?.reason === 'string' ? body.reason : undefined };
            }
            return { status: 'ready', plan: body.plan, fiveHour: body.fiveHour, weekly: body.weekly };
          } catch {
            return { status: 'unavailable' };
          }
        };

        ctx.slots.inject(SLOT, () =>
          ctx.slots.register(
            {
              name: SLOT,
              id: ENTRY_ID,
              order: ENTRY_ORDER,
              // The framework seats `t` for this namespace and re-seats it on a
              // locale switch, so the entry never holds a stale translation.
              locale: LOCALE_NS,
              inject: () => ({ readBalance, readPlanUsage }),
            },
            BalanceDock,
          ),
        );
      },
    };
  },
});
