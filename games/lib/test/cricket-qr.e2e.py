# The first-time player's path in Chak De Fatte, with browser phones only: scan the title's code,
# tap START, HOLD picks PLAY / MULTIPLAYER, HOLD takes a seat, hold to start, HOLD skips the walk-out.
# Two emulated phones (deviceorientation at 60 Hz) over WebRTC through the dev signaling in tools/serve.py.
# Starts its own server on a spare port. Usage: python games/lib/test/cricket-qr.e2e.py
import os, subprocess, sys, time, socket
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); n = s.getsockname()[1]; s.close(); return n
PORT = free_port()
PHONE_INIT = """
window.__orient = { alpha: 0, beta: 60, gamma: 0 };
// (the init script also runs in the blank page before navigation, which has no DeviceOrientationEvent)
if (typeof DeviceOrientationEvent !== 'undefined') setInterval(() => { const o = window.__orient, n = () => (Math.random() - 0.5) * 0.02;
  window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { alpha: o.alpha + n(), beta: o.beta + n(), gamma: o.gamma + n() })); }, 16);
"""
fails = []
def check(ok, what):
    print(('PASS ' if ok else 'FAIL ') + what)
    if not ok: fails.append(what)

def main():
    srv = subprocess.Popen([sys.executable, os.path.join(ROOT, 'tools', 'serve.py'), str(PORT)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(0.8)
        with sync_playwright() as p:
            # GPU on: software rendering makes the game page answer phones seconds late
            b = p.chromium.launch(headless=True, args=['--headless=new', '--mute-audio', '--use-gl=angle', '--use-angle=d3d11', '--ignore-gpu-blocklist',
                                                       '--disable-features=WebRtcHideLocalIpsWithMdns', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'])
            errs = []
            pg = b.new_page(viewport={'width': 1600, 'height': 900})
            pg.on('pageerror', lambda e: errs.append('pc: ' + str(e)[:300]))
            pg.goto(f'http://127.0.0.1:{PORT}/cricket/?rec=0')
            pg.wait_for_function("window.__cricket && document.querySelector('#t-scan .mml-card')", timeout=30000)
            check(pg.evaluate("!!document.querySelector('#t-scan .cq svg')"), 'the title shows the scan card with a QR')
            url = pg.evaluate("MimicLink.url('grip')").replace('localhost', '127.0.0.1')
            phs = []
            for i in range(2):
                ctx = b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
                ctx.grant_permissions(['accelerometer', 'gyroscope', 'magnetometer']); ctx.add_init_script(PHONE_INIT)
                ph = ctx.new_page(); ph.on('pageerror', lambda e: errs.append('phone: ' + str(e)[:300]))
                ph.goto(url)
                check(ph.is_visible('#go') and not ph.is_visible('#pick'), f'phone {i + 1} opens on one START (the game asked for Grip)')
                ph.wait_for_function("__mimicPhone.S.conn === 'ok'", timeout=30000)
                ph.wait_for_function("document.getElementById('gname').textContent === 'Chak De Fatte Cricket'", timeout=30000)
                ph.tap('#go'); phs.append(ph)
                if i == 0:
                    pg.wait_for_function("MimicLink.phones().some(p => p.live)", timeout=40000)
                    pg.wait_for_timeout(1200)   # the card refreshes once a second
                    check(pg.evaluate("document.querySelector('#t-scan .mml-card.on') !== null && /Phone ready/.test(document.querySelector('#t-scan').textContent)"), 'the card turns into "Phone ready"')
                    check('HOLD' in ph.evaluate("document.getElementById('hint').textContent"), 'the phone says what to press: ' + ph.evaluate("document.getElementById('hint').textContent"))
            pg.wait_for_function("MimicLink.phones().filter(p => p.live).length === 2", timeout=40000)
            pg.wait_for_timeout(1200)
            check(pg.evaluate("/MULTIPLAYER/.test(document.querySelector('#t-scan').textContent)"), 'two phones in: the card points at MULTIPLAYER')

            def press(ph, ms=150):
                ph.evaluate("__mimicPhone.press('a', true)"); pg.wait_for_timeout(ms); ph.evaluate("__mimicPhone.press('a', false)"); pg.wait_for_timeout(300)
            def one_press(ph, cond, what, ms=150):
                press(ph, ms)
                check(pg.evaluate(cond), what)
            one_press(phs[0], "__cricket.G.screen === 'lobby'", 'one HOLD on the title opens the lobby')
            pg.wait_for_timeout(400)
            one_press(phs[0], "__cricket.lobby.st.slots.filter(Boolean).length === 1", 'one HOLD takes the first seat')
            one_press(phs[1], "__cricket.lobby.st.slots.filter(Boolean).length === 2", 'one HOLD takes the second seat')
            one_press(phs[0], "__cricket.G.inGame", 'holding HOLD starts the match', ms=1100)
            pg.wait_for_function("__cricket.G.walk && __cricket.G.walk.t > 0.6", timeout=40000)
            pg.evaluate("window.__walk = __cricket.G.walk")   # this walk: another may start once it ends
            press(phs[0]); pg.wait_for_timeout(300)
            check(pg.evaluate("!!__walk.skipped"), 'HOLD skips the walk-out')
            pg.wait_for_timeout(1500)
            hints = [ph.evaluate("document.getElementById('hint').textContent") for ph in phs]
            check(any(h.startswith('Batting') for h in hints) and any(h.startswith('Bowling') for h in hints), f'each phone shows its own prompt: {hints}')
            check(not errs, f'no page errors: {errs}')
            b.close()
    finally:
        srv.terminate()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED')
    sys.exit(1 if fails else 0)

main()
