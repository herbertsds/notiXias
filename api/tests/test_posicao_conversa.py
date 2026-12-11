"""Posição de uma conversa na fila (D42): `_conversation_sort_id` (3 regras) e `reposition_conversations` (correção)."""
from datetime import datetime, timezone

from app import services as svc

from .helpers import append, citem, queue
from .test_ordem_profunda import _fila, post, sid, unread_ids


def it(i, author="a", unread=False):
    return {"id": i, "author": author, "unread": unread}


# ---------- a função pura ----------
def test_regra1_original_ou_resposta_acima_nao_lida_vale_o_item_mais_recente_nao_lido():
    # raiz (10) lida, resposta 1 (11) NÃO lida, última (12) não lida -> a mais recente não lida: 12
    assert svc._conversation_sort_id([it(10), it(11, unread=True), it(12, unread=True)], {"a"}, 5) == "12"
    # raiz não lida, resposta 1 e última lidas: o mais recente NÃO LIDO é a raiz
    assert svc._conversation_sort_id([it(10, unread=True), it(11), it(12)], {"a"}, 5) == "10"


def test_regra2_original_lido_ou_fora_da_fila_vale_a_primeira_resposta_seguida_depois_do_ultimo_lido():
    itens = [it(10, "raiz"), it(20, "seguida"), it(30, "outra"), it(40, "seguida", unread=True)]
    # 20 é de conta seguida e posterior ao último lido (15): entra por ela, não pela última
    assert svc._conversation_sort_id(itens, {"seguida"}, 15) == "20"
    # 20 é anterior ao último lido (25): a primeira seguida posterior é a 40
    assert svc._conversation_sort_id(itens, {"seguida"}, 25) == "40"
    # a raiz, mesmo seguida, não conta como resposta
    assert svc._conversation_sort_id([it(10, "seguida"), it(40, "x", unread=True)], {"seguida"}, 5) == "40"


def test_regra3_sem_resposta_seguida_posterior_vale_a_resposta_mais_recente_nunca_antes_do_ultimo_lido():
    itens = [it(10, "raiz"), it(20, "estranho"), it(30, "estranho", unread=True)]
    assert svc._conversation_sort_id(itens, {"seguida"}, 15) == "30"
    # tudo anterior ao último lido: não vai para antes dele
    assert svc._conversation_sort_id(itens, {"seguida"}, 50) == "50"
    # sem ponteiro de leitura
    assert svc._conversation_sort_id(itens, set(), None) == "30"


# ---------- pela busca (append) ----------
def test_conversa_nova_inteira_entra_pela_primeira_resposta_seguida_e_nao_pela_raiz(client):
    _fila(client)  # lida 09:00; não lidas 10, 11, 12
    # tudo novo (nada da conversa está na fila): raiz 10:30 (conta_x), respostas 11:15 (conta_y) e 11:45 (conta_z)
    # -> regra 2: a 1ª resposta seguida posterior ao último lido (11:15); a referência (11:45) é a última resposta
    append(client, [citem(sid(10, 30), "conta_x", 1), citem(sid(11, 15), "conta_y", 1), citem(sid(11, 45), "conta_z", 1)])
    ids = unread_ids(client)
    assert ids == [sid(10), sid(11), sid(11, 45), sid(12)]


def test_conversa_com_registro_nao_lido_na_fila_mantem_o_lugar(client):
    _fila(client)
    append(client, [post(10, 30, "conta_y")])                                 # a resposta 1 já está na fila, não lida
    # a conversa chega com raiz (10:15, nova) + resposta 1 (conhecida, não lida) + resposta 2 (11:45, nova)
    # o que está na fila é o registro da resposta 1: ele mantém o lugar (D36) e só troca o link para a resposta 2
    append(client, [citem(sid(10, 15), "conta_x", 1), citem(sid(10, 30), "conta_y", 1), citem(sid(11, 45), "conta_z", 1)])
    ids = unread_ids(client)
    assert ids.index(sid(10, 30)) == ids.index(sid(10)) + 1


def test_raiz_antiga_lida_e_resposta_de_hoje_entra_pela_resposta(client):
    _fila(client)
    # raiz muito antiga já lida (conhecida); a resposta de 11:30 é nova
    append(client, [post(1, 0, "conta_r", d=1)])
    client.post("/api/v1/views", json={"seqs": [5]})
    append(client, [citem(sid(1, 0, 1), "conta_r", 1), citem(sid(11, 30), "conta_r", 1)])
    assert unread_ids(client) == [sid(10), sid(11), sid(11, 30), sid(12)]


def test_raiz_fora_da_fila_regra2_primeira_resposta_seguida_depois_do_ultimo_lido(client, db):
    _fila(client)
    # só a lista completa de seguidos vale: conta_s é seguida; conta_n não
    db.following.insert_many([{"_id": "conta_a", "handle": "conta_a"}, {"_id": "conta_s", "handle": "conta_s"}])
    db.meta.update_one({"_id": "following"}, {"$set": {"last_full_at": datetime.now(timezone.utc)}}, upsert=True)
    # raiz já lida (conhecida), resposta 1 (10:30, conta_s) já lida, última (11:30, conta_n) nova
    append(client, [post(1, 0, "conta_r", d=1), post(10, 30, "conta_s")])
    client.post("/api/v1/views", json={"seqs": [5, 6]})
    append(client, [citem(sid(1, 0, 1), "conta_r", 1), citem(sid(10, 30), "conta_s", 1), citem(sid(11, 30), "conta_n", 1)])
    # a resposta seguida (10:30) é posterior ao último lido (09:00): a conversa entra por ela
    ids = unread_ids(client)
    assert ids.index(sid(11, 30)) == ids.index(sid(10)) + 1 and ids[ids.index(sid(11, 30)) + 1] == sid(11)


# ---------- correção da fila ----------
def test_correcao_caso_real_raiz_antiga_com_resposta_de_hoje_vai_para_a_posicao_da_resposta(client, db):
    _fila(client)  # lida 09:00; não lidas 10, 11, 12
    # raiz antiga (2024) e resposta de hoje (13:00), do mesmo autor, capturadas como posts simples
    append(client, [post(13, 0, "conta_r"), post(1, 0, "conta_r", d=1)])
    raiz, resp = sid(1, 0, 1), sid(13)
    assert unread_ids(client)[0] == raiz  # a raiz antiga foi para o começo: o erro
    seq_raiz = db.entries.find_one({"tweet_id": raiz})["seq"]
    db.entries.update_one({"tweet_id": resp}, {"$set": {"covered": True, "covered_by": seq_raiz, "cover_tentative": False}})
    cursor_antes = db.state.find_one({"_id": "main"})["cursor_seq"]

    r = svc.reposition_conversations(db, backup="bk_teste")
    assert r == {"checked": 1, "moved": 1}
    assert unread_ids(client) == [sid(10), sid(11), sid(12), raiz]
    e = db.entries.find_one({"seq": seq_raiz})
    assert e["sort_id"] == resp and e["read_at"] is None
    assert db.state.find_one({"_id": "main"})["cursor_seq"] == cursor_antes
    bk = list(db["bk_teste"].find({"seq": seq_raiz}))
    assert len(bk) == 1 and bk[0]["sort_id"] == raiz
    # idempotente: segunda passada não mexe em nada
    assert svc.reposition_conversations(db, backup="bk_teste") == {"checked": 1, "moved": 0}
