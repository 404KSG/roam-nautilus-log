#!/usr/bin/env python3
"""Pointer and keyboard activation against the synthetic Desk host."""
import importlib.util
import os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
OUT = Path(os.environ.get('DESK_CLICK_TEST_OUT', '/tmp/nautilus-desk-click'))


def run():
    spec = importlib.util.spec_from_file_location('fixture', ROOT / 'test/desk-view.py')
    fixture = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fixture)
    fixture.OUT = OUT
    fixture.bundle()
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            page = browser.new_page(viewport={'width': 1280, 'height': 1000})
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto((OUT / 'index.html').as_uri())
            page.wait_for_function('() => window.deskHarness?.mount')
            page.evaluate('''() => { deskHarness.mount({count:3});
              deskHarness.api.addChild('embed-entry','plan-desk','{{embed: ((outside-source))}}'); }''')
            page.get_by_role('button', name='Open Desk', exact=True).click()
            expect(page.locator('.nautilus-desk')).to_have_attribute('data-status', 'ready')
            def card(uid): return page.locator(f'.nautilus-desk__card[data-task-uid="{uid}"]')
            def close(): page.locator('.rm-desk__side--end').get_by_role('button', name='Close', exact=True).click()
            page.evaluate('''() => { window.layersAdded = 0; new MutationObserver(records => {
              for (const record of records) for (const node of record.addedNodes)
                if (node.nodeType === 1 && (node.matches('.nautilus-desk__focus-layer') || node.querySelector('.nautilus-desk__focus-layer'))) layersAdded++;
            }).observe(document.body, {childList:true, subtree:true}); }''')
            card('task-0').click()
            expect(page.locator('.nautilus-desk__native')).to_have_attribute('data-task-uid', 'task-0')
            close()
            page.evaluate('() => { layersAdded=0; deskHarness.api.stats.opened.length=0; }')
            # The second press starts before the preview timer but ends after it.
            card('task-1').click()
            page.mouse.down(click_count=2)
            page.wait_for_timeout(310)
            page.mouse.up(click_count=2)
            page.wait_for_function('deskHarness.api.stats.opened.length === 1')
            page.wait_for_timeout(600)
            assert page.evaluate('() => ({opened:deskHarness.api.stats.opened, layers:layersAdded})') == {'opened':[{'uid':'task-1','sidebar':False}], 'layers':0}
            card('embed-entry').dblclick(delay=80)
            page.wait_for_function('deskHarness.api.stats.opened.length === 2')
            assert page.evaluate('deskHarness.api.stats.opened[1]') == {'uid':'outside-source','sidebar':False}
            card('task-2').dispatch_event('dblclick', {'detail': 2})
            page.wait_for_function('deskHarness.api.stats.opened.length === 3')
            assert page.evaluate('deskHarness.api.stats.opened[2]') == {'uid':'task-2','sidebar':False}
            card('task-0').locator('[role=button]').focus()
            page.keyboard.press('Enter')
            expect(page.locator('.nautilus-desk__focus-layer')).to_have_count(1, timeout=400)
            close()
            card('task-0').click(modifiers=['Shift'])
            page.wait_for_function('deskHarness.api.stats.opened.length === 4')
            assert page.evaluate('deskHarness.api.stats.opened[3]') == {'uid':'task-0','sidebar':True}
            card('task-0').click()
            page.evaluate('deskHarness.api.remove("task-0")')
            page.wait_for_timeout(600)
            expect(page.locator('.nautilus-desk__focus-layer')).to_have_count(0)
            card('task-1').click()
            page.evaluate('''() => { const el=document.querySelector('[data-task-uid="task-1"]');
              el.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));
              el.dispatchEvent(new DragEvent('dragend',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));
              el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,detail:2})); }''')
            page.wait_for_timeout(600)
            expect(page.locator('.nautilus-desk__focus-layer')).to_have_count(0)
            assert page.evaluate('deskHarness.api.stats.opened.length') == 4
            card('task-1').click()
            page.locator('#page-after').click()
            page.wait_for_timeout(600)
            expect(page.locator('.nautilus-desk__focus-layer')).to_have_count(0)
            card('task-1').click()
            page.get_by_role('button', name='Open Desk', exact=True).click()
            page.wait_for_timeout(600)
            expect(page.locator('.nautilus-desk__focus-layer')).to_have_count(0)
            assert not errors, errors
            # Exercise the production navigation adapter with the real Desk click path.
            page.evaluate('''() => { location.hash='#/offline/desk-fixture/page/start';
              deskHarness.mount({count:3, navigationIntegration:true});
              deskHarness.api.addChild('embed-entry','plan-desk','{{embed: ((outside-source))}}'); }''')
            page.wait_for_timeout(100)
            page.get_by_role('button', name='Open Desk', exact=True).click()
            expect(page.locator('.nautilus-desk')).to_have_attribute('data-status', 'ready')
            page.evaluate("window.deskNavigationError='ordinary navigation failure'")
            card('task-0').dblclick()
            expect(page.locator('.nautilus-desk__notice')).to_have_text('ordinary navigation failure')
            page.evaluate("window.deskNavigationError='roamAlphaApi maximum mutation rate limit exceeded: 1500 per 60000 milliseconds'")
            page.evaluate('layersAdded=0')
            card('embed-entry').dblclick()
            page.wait_for_function("location.hash === '#/offline/desk-fixture/page/outside-source'")
            expect(page.locator('.nautilus-desk__notice')).to_have_text('')
            assert page.evaluate('deskHarness.api.stats.opened') == [{'uid':'task-0','sidebar':False}, {'uid':'outside-source','sidebar':False}]
            assert page.evaluate('layersAdded') == 0
            page.evaluate("window.deskNavigationError=''; deskHarness.api.failNextMove()")
            card('task-1').get_by_role('button', name='Move to top').click()
            expect(page.locator('.nautilus-desk__notice')).to_contain_text('Move failed')
            card('task-2').dblclick()
            page.wait_for_function('deskHarness.api.stats.opened.length === 3')
            expect(page.locator('.nautilus-desk__notice')).to_contain_text('Move failed')
            assert not errors, errors
            print('PASSED: Desk click, double-click, source resolution, keyboard, cancellation, drag suppression and quota fallback')
        finally:
            browser.close()


if __name__ == '__main__':
    run()
