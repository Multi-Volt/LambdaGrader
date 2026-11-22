"""Shared test setup: serves the site on localhost, opens it in headless Chromium, and records
every network request, Content-Security-Policy violation and console error, so each test can
check that nothing left the machine."""
import functools, http.server, os, socketserver, threading
from contextlib import contextmanager
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
SITE = os.path.dirname(HERE)
OUT = os.path.join(HERE, 'out')
os.makedirs(OUT, exist_ok=True)

CSP_PROBE = """document.addEventListener('securitypolicyviolation', (e) => {
  (window.__csp = window.__csp || []).push(e.violatedDirective + ' ' + e.blockedURI); });"""


class _Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


@contextmanager
def site():
    """Yields the base URL of a local server for the repository root."""
    handler = functools.partial(_Quiet, directory=SITE)
    socketserver.TCPServer.allow_reuse_address = True
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler) as srv:
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            yield f'http://localhost:{srv.server_address[1]}/'
        finally:
            srv.shutdown()


class Session:
    """A browser page on the app plus everything it tried to do."""

    def __init__(self, p, base):
        self.base = base
        self.browser = p.chromium.launch()
        self.context = self.browser.new_context(viewport={'width': 1400, 'height': 1000}, accept_downloads=True)
        self.context.add_init_script(CSP_PROBE)
        self.requests, self.errors, self.csp_blocked = [], [], set()
        self.context.on('request', lambda r: self.requests.append(r.url))
        self.context.on('requestfailed', lambda r: self.csp_blocked.add(r.url) if 'csp' in (r.failure or '').lower() else None)
        self.page = self.context.new_page()
        self.page.on('console', lambda m: self.errors.append(m.text) if m.type == 'error' else None)
        self.page.on('pageerror', lambda e: self.errors.append('PAGEERROR ' + str(e)))
        self.page.on('dialog', lambda d: d.accept())
        self.page.goto(base)

    def foreign_requests(self):
        """Requests to anything but the local test server that the browser did not stop
        with the CSP. Must stay empty."""
        own = urlparse(self.base).netloc
        return [u for u in self.requests if urlparse(u).scheme in ('http', 'https', 'ws', 'wss')
                and urlparse(u).netloc != own and u not in self.csp_blocked]

    def csp_violations(self):
        return self.page.evaluate('window.__csp || []')

    def close(self):
        self.browser.close()


@contextmanager
def app():
    with site() as base, sync_playwright() as p:
        s = Session(p, base)
        try:
            yield s
        finally:
            s.close()


def wait_js(page, expr, timeout=20):
    """Polls a JS expression until it is truthy. (page.wait_for_function evaluates strings
    inside the page, which the app's CSP correctly blocks.)"""
    import time
    end = time.time() + timeout
    while time.time() < end:
        if page.evaluate(expr):
            return
        time.sleep(0.1)
    raise TimeoutError(f'timed out waiting for {expr}')
