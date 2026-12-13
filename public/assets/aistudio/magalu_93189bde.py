"""Magazine Luiza: Busca automática com Playwright em modo Stealth (Furtivo) para contornar bloqueios.
"""
import json
import logging
import re
import time
from urllib.parse import quote

from bs4 import BeautifulSoup
from playwright.sync_api import sync_playwright

from ..config import config
from ..models import Oferta
from ..nichos import expandir, ler_selecao
from ..utils import parse_preco_br

log = logging.getLogger("ofertas.magalu")

URL_BUSCA = "https://www.magazineluiza.com.br/busca/{term}/"

def e_link(url: str) -> bool:
    return any(d in url for d in ("magazineluiza.com.br", "magazinetvoce.com.br", "magazinevoce.com.br", "mglu.ec"))


def buscar_ofertas() -> list[Oferta]:
    selecao = ler_selecao()
    dados_nichos = expandir(selecao)
    termos = dados_nichos.get("magalu") or ["smartphone", "notebook", "tv", "airfryer"]

    ofertas: dict[str, Oferta] = {}
    tag_afiliado = getattr(config, "magalu_tag", "") or "magazinemegaachados027"

    try:
        with sync_playwright() as p:
            # Argumentos especiais para desativar a deteção de automação (Stealth Mode)
            browser = p.chromium.launch(
                headless=True,
                args=["--disable-blink-features=AutomationControlled"]
            )
            context = browser.new_context(
                user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
                viewport={"width": 1366, "height": 768}
            )
            page = context.new_page()
            
            # Ocultar a flag webdriver do navegador para enganar o Cloudflare
            page.add_init_script("Object.defineProperty(navigator, 'webdriver', {get: () => undefined})")

            for termo in termos:
                url = URL_BUSCA.format(term=quote(termo))
                try:
                    page.goto(url, wait_until="domcontentloaded", timeout=30000)
                    page.wait_for_timeout(3000)

                    # Forçar um pequeno scroll para ativar o lazy-loading da Magalu
                    page.evaluate("window.scrollBy(0, 600)")
                    page.wait_for_timeout(1500)

                    html = page.content()
                    soup = BeautifulSoup(html, "lxml")
                    encontradas = 0

                    # Tentar extrair do JSON oculto da página
                    script_tag = soup.find("script", id="__NEXT_DATA__")
                    if script_tag and script_tag.string:
                        try:
                            data = json.loads(script_tag.string)
                            page_props = data.get("props", {}).get("pageProps", {})
                            produtos = (
                                page_props.get("data", {}).get("search", {}).get("products", []) or 
                                page_props.get("products", [])
                            )
                            
                            for p in produtos:
                                id_produto = str(p.get("id") or p.get("code") or "")
                                titulo = p.get("title") or p.get("name") or ""
                                if not id_produto or not titulo:
                                    continue
                                
                                price_info = p.get("price", {}) if isinstance(p.get("price"), dict) else {}
                                preco = price_info.get("bestPrice") or price_info.get("price") or p.get("price")
                                if isinstance(preco, str): 
                                    preco = parse_preco_br(preco)
                                
                                imagem = p.get("image") or p.get("img") or ""
                                if isinstance(imagem, list) and imagem: 
                                    imagem = imagem[0]
                                
                                url_produto = f"https://www.magazineluiza.com.br/p/{id_produto}/"
                                url_afiliado = f"https://www.magazinevoce.com.br/{tag_afiliado}/p/{id_produto}/"
                                
                                ofertas[id_produto] = Oferta(
                                    plataforma="magalu", id_produto=id_produto, titulo=titulo[:120],
                                    url_afiliado=url_afiliado, url_produto=url_produto, preco=preco,
                                    imagem=imagem, extra="Magalu"
                                )
                                encontradas += 1
                        except Exception as e:
                            pass

                    # Fallback: Se o JSON falhar, varrer o HTML renderizado
                    if encontradas == 0:
                        links = soup.find_all("a", href=True)
                        for link in links:
                            href = link["href"]
                            if "/p/" not in href: 
                                continue
                            
                            m_id = re.search(r'/p/(?:[^/]+/)?([a-z0-9]+)', href)
                            if not m_id: 
                                continue
                            id_produto = m_id.group(1)
                            
                            if id_produto in ofertas: 
                                continue

                            titulo = link.get_text(separator=" ", strip=True)
                            titulo = re.sub(r'\s+', ' ', titulo).strip()
                            if len(titulo) < 5: 
                                continue

                            m_preco = re.search(r'R\$\s?([\d.,]+)', titulo)
                            preco = parse_preco_br(m_preco.group(1)) if m_preco else None

                            url_produto = f"https://www.magazineluiza.com.br/p/{id_produto}/"
                            url_afiliado = f"https://www.magazinevoce.com.br/{tag_afiliado}/p/{id_produto}/"

                            ofertas[id_produto] = Oferta(
                                plataforma="magalu", id_produto=id_produto, titulo=titulo[:120],
                                url_afiliado=url_afiliado, url_produto=url_produto, preco=preco,
                                imagem=None, extra="Magalu"
                            )
                            encontradas += 1

                    log.info("Magalu ('%s'): %d ofertas encontradas", termo, encontradas)
                except Exception as e:
                    log.error("Erro na busca Magalu ('%s'): %s", termo, e)

            browser.close()
    except Exception as e:
        log.error("Falha geral no Playwright Magalu: %s", e)

    return list(ofertas.values())


def converter(url: str) -> Oferta:
    m = re.search(r'/p/(?:[^/]+/)?([a-z0-9]+)', url)
    id_produto = m.group(1) if m else "magalu_" + str(int(time.time()))
    tag_afiliado = getattr(config, "magalu_tag", "") or "magazinemegaachados027"
    url_afiliado = f"https://www.magazinevoce.com.br/{tag_afiliado}/p/{id_produto}/"

    titulo = f"Produto Magalu ({id_produto})"
    preco = None
    imagem = None

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--disable-blink-features=AutomationControlled"])
            page = browser.new_page(user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
            page.add_init_script("Object.defineProperty(navigator, 'webdriver', {get: () => undefined})")
            
            page.goto(url, wait_until="domcontentloaded", timeout=25000)
            page.wait_for_timeout(2000)

            html = page.content()
            m_title = re.search(r'<h1[^>]*>(.*?)</h1>', html)
            if m_title:
                titulo = re.sub(r'<[^>]+>', '', m_title.group(1)).strip()

            m_preco = re.search(r'R\$\s?([\d.,]+)', html)
            if m_preco:
                preco = parse_preco_br(m_preco.group(1))

            browser.close()
    except Exception as e:
        log.error("Erro ao converter Magalu: %s", e)

    return Oferta(
        plataforma="magalu", id_produto=id_produto, titulo=titulo, url_afiliado=url_afiliado,
        url_produto=url, preco=preco, imagem=imagem, extra="Magalu"
    )