/* Exercise the packaged extension in the runner's installed Chrome using CDP. */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function check() {
    const profile = mkdtempSync(join(tmpdir(), 'mublock-chrome-'));
    const chrome = spawn('google-chrome', [
        '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
        '--enable-unsafe-extension-debugging', '--remote-debugging-pipe',
        '--user-data-dir=' + profile, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'] });
    const closed = new Promise(resolve => chrome.once('close', resolve));
    let buffer = '', id = 0;
    const pending = new Map();
    chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\0')) !== -1) {
            const message = JSON.parse(buffer.slice(0, end));
            buffer = buffer.slice(end + 1);
            pending.get(message.id)?.(message);
        }
    });
    function send(method, params = {}, sessionId) {
        const key = ++id;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('Timeout: ' + method)), 20000);
            pending.set(key, message => {
                clearTimeout(timer);
                pending.delete(key);
                if (message.error) reject(Error(JSON.stringify(message.error)));
                else resolve(message.result);
            });
            chrome.stdio[3].write(JSON.stringify({ id: key, method, params, sessionId }) + '\0');
        });
    }
    try {
        const extension = await send('Extensions.loadUnpacked', { path: resolve(process.argv[2]) });
        const { targetId } = await send('Target.createTarget', {
            url: 'chrome-extension://' + extension.id + '/dashboard.html',
        });
        const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
        for (let attempt = 0; attempt < 50; attempt++) {
            const ready = await send('Runtime.evaluate', {
                expression: 'document.readyState === "complete" && Boolean(globalThis.chrome?.runtime?.id)',
            }, sessionId);
            if (ready.result.value) break;
            await delay(100);
        }
        const result = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
            expression: '(' + (async () => {
                const dnr = chrome.declarativeNetRequest;
                const id = 'stevoisiak-ai';
                const match = async host => (await dnr.testMatchOutcome({
                    url: 'https://widget.molin.ai/shop-ai.js', initiator: 'https://' + host,
                    type: 'script',
                })).matchedRules.some(rule => rule.rulesetId === id);
                const initiallyEnabled = (await dnr.getEnabledRulesets()).includes(id);
                const initiallyMatched = await match('euronics.hu');
                await dnr.updateEnabledRulesets({ enableRulesetIds: [id] });
                const positive = await match('euronics.hu');
                const unrelated = await match('example.org');
                await dnr.updateEnabledRulesets({ disableRulesetIds: [id] });
                return [initiallyEnabled, initiallyMatched, positive, unrelated, await match('euronics.hu')];
            }).toString() + ')()',
        }, sessionId);
        assert.ifError(result.exceptionDetails && Error(JSON.stringify(result.exceptionDetails)));
        assert.deepEqual(result.result.value, [false, false, true, false, false]);
        console.log('Stevo list defaults, enabled match, unrelated initiator and disabled behavior passed.');
    } finally {
        chrome.kill();
        await closed;
        rmSync(profile, { recursive: true, force: true });
    }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
