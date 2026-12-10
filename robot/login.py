"""Login MANUAL no X para o robô (rode no SEU computador; nada é automatizado).

Abre um Camoufox (Firefox anti-detecção) com janela; você entra na conta normalmente (usuário, senha, verificação).
Quando a página inicial carregar, a sessão (cookies) é salva em .secrets/x_state.json e a janela fecha. Depois: scripts/robot_install_session.sh
"""
import sys
import time
from pathlib import Path

from camoufox.sync_api import Camoufox

OUT = Path(__file__).resolve().parent.parent / ".secrets" / "x_state.json"


def main() -> int:
    OUT.parent.mkdir(exist_ok=True)
    # Camoufox: Firefox com identidade de navegador coerente e sem a marca de automação (o X reconhece o Chromium do
    # Playwright). Contexto novo e temporário: nada do seu navegador de uso diário é tocado.
    try:
        cm = Camoufox(headless=False, locale="pt-BR", i_know_what_im_doing=True)
        browser = cm.__enter__()
    except Exception as e:  # noqa: BLE001
        print(f"Não consegui abrir o Camoufox ({str(e)[:120]}). Rode de novo scripts/robot_login.sh.", file=sys.stderr)
        return 1
    try:
        ctx = browser.new_context(locale="pt-BR", timezone_id="America/Sao_Paulo", no_viewport=True)
        page = ctx.new_page()
        page.goto("https://x.com/login")
        print("Entre na conta do X na janela que abriu. Tenho 10 minutos; ao chegar na página inicial eu salvo e fecho.")
        deadline = time.time() + 600
        while time.time() < deadline:
            time.sleep(2)
            try:
                logged = page.url.split("?")[0].rstrip("/") == "https://x.com/home" and any(
                    c["name"] == "auth_token" for c in ctx.cookies("https://x.com")
                )
            except Exception:  # noqa: BLE001
                continue
            if logged:
                time.sleep(3)  # deixa o X terminar de gravar os cookies
                ctx.storage_state(path=str(OUT))
                OUT.chmod(0o600)
                print(f"Sessão salva em {OUT}")
                return 0
        print("Tempo esgotado sem concluir o login.", file=sys.stderr)
        return 1
    finally:
        cm.__exit__(None, None, None)


if __name__ == "__main__":
    sys.exit(main())
