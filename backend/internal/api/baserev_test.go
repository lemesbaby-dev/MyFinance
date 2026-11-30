package api

import (
	"testing"
)

// Issue #26: a operação diz em que `rev` do documento se baseou (`base_rev`); se o documento mudou depois disso, o
// servidor não aplica e responde `stale` com a versão atual. Operação sem `base_rev` segue como antes.

// based põe o base_rev numa operação.
func based(o m, rev int64) m {
	o["base_rev"] = rev
	return o
}

// pushRes envia o lote e devolve os resultados inteiros (status, rev, data).
func (e *env) pushRes(tok string, cursor int64, ops ...m) []map[string]any {
	e.t.Helper()
	code, o, _ := e.do("POST", "/api/sync", tok, m{"ops": ops, "cursor": cursor})
	if code != 200 {
		e.t.Fatalf("push: %d %v", code, o)
	}
	var out []map[string]any
	for _, r := range o["results"].([]any) {
		out = append(out, r.(map[string]any))
	}
	return out
}

func statuses(res []map[string]any) []string {
	var st []string
	for _, r := range res {
		st = append(st, r["status"].(string))
	}
	return st
}

func revOf(r map[string]any) int64 {
	f, _ := r["rev"].(float64)
	return int64(f)
}

// at devolve o documento vivo, o rev dele e o cursor de quem acabou de ler tudo.
func (e *env) at(tok, id string) (map[string]any, int64, int64) {
	e.t.Helper()
	ch, cursor, _ := e.pull(tok, 0)
	for _, c := range ch {
		if c.ID == id && !c.Deleted {
			return c.Data, c.Rev, cursor
		}
	}
	return nil, 0, cursor
}

func seedTx(e *env) (rev, cursor int64) {
	e.t.Helper()
	wantStatus(e.t, e.push("", upsert("account", "acc1", account("A")), upsert("transaction", "tx1", expense("acc1", nil))), "ok", "ok")
	_, rev, cursor = e.at("", "tx1")
	return
}

func TestBaseRevDoisAparelhosOfflineEditamOMesmoLancamento(t *testing.T) {
	for name, edits := range map[string][2]m{
		"campos diferentes": {{"amount_cents": 2000}, {"notes": "do aparelho B"}},
		"o mesmo campo":     {{"amount_cents": 2000}, {"amount_cents": 3000}},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			base, cursor := seedTx(e)
			// A chega primeiro
			a := e.pushRes("", cursor, based(upsert("transaction", "tx1", expense("acc1", edits[0])), base))
			wantStatus(t, statuses(a), "ok")
			if revOf(a[0]) <= base {
				t.Fatalf("ok deveria devolver o rev novo: %v", a[0])
			}
			// B editou sobre a mesma versão: não é aplicado, e recebe a versão que ficou valendo
			mine := expense("acc1", edits[1])
			b := e.pushRes("", cursor, based(upsert("transaction", "tx1", mine), base))
			wantStatus(t, statuses(b), "stale")
			cur, _ := b[0]["data"].(map[string]any)
			if revOf(b[0]) != revOf(a[0]) || cur["amount_cents"] != float64(2000) {
				t.Errorf("stale deveria trazer o documento atual: %v", b[0])
			}
			d, rev, _ := e.at("", "tx1")
			if d["amount_cents"] != float64(2000) || d["notes"] != "" || rev != revOf(a[0]) {
				t.Errorf("a edição de A foi sobrescrita: %v rev %d", d, rev)
			}
			// reenviar a mesma operação (resposta perdida) devolve a mesma coisa: stale não entra em sync_ops
			again := based(upsert("transaction", "tx1", mine), base)
			wantStatus(t, statuses(e.pushRes("", cursor, again)), "stale")
			wantStatus(t, statuses(e.pushRes("", cursor, again)), "stale")
			// "usar a minha": o usuário viu e regrava sobre a versão atual
			wantStatus(t, statuses(e.pushRes("", cursor, based(upsert("transaction", "tx1", mine), rev))), "ok")
			if d, _, _ := e.at("", "tx1"); d["amount_cents"] != mine["amount_cents"].(int) && d["amount_cents"] != float64(mine["amount_cents"].(int)) {
				t.Errorf("a escolha do usuário não valeu: %v", d)
			}
		})
	}
}

func TestBaseRevMesmaEdicaoNosDoisAparelhosNaoEhConflito(t *testing.T) {
	e := newEnv(t)
	base, cursor := seedTx(e)
	paid := m{"status": "paid", "paid_at": "2026-10-11"}
	a := e.pushRes("", cursor, based(upsert("transaction", "tx1", expense("acc1", paid)), base))
	b := e.pushRes("", cursor, based(upsert("transaction", "tx1", expense("acc1", paid)), base))
	wantStatus(t, statuses(b), "ok")
	if _, rev, _ := e.at("", "tx1"); rev != revOf(a[0]) || revOf(b[0]) != rev {
		t.Errorf("conteúdo idêntico não deveria regravar: rev %d, a %v, b %v", rev, a[0], b[0])
	}
}

func TestBaseRevEditarContraExcluir(t *testing.T) {
	e := newEnv(t)
	base, cursor := seedTx(e)
	a := e.pushRes("", cursor, based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 2000})), base))
	// B excluiu offline o que A editou: a exclusão não é aplicada (a edição de A não some em silêncio)
	b := e.pushRes("", cursor, based(op("transaction", "tx1", "delete", nil), base))
	wantStatus(t, statuses(b), "stale")
	if cur, _ := b[0]["data"].(map[string]any); cur["amount_cents"] != float64(2000) || revOf(b[0]) != revOf(a[0]) {
		t.Errorf("stale da exclusão deveria trazer o documento atual: %v", b[0])
	}
	if d, _, _ := e.at("", "tx1"); d == nil {
		t.Fatal("o lançamento foi excluído apesar de ter mudado")
	}
	// "excluir mesmo assim": sobre a versão atual, vale
	wantStatus(t, statuses(e.pushRes("", cursor, based(op("transaction", "tx1", "delete", nil), revOf(a[0])))), "ok")
	if d, _, _ := e.at("", "tx1"); d != nil {
		t.Errorf("exclusão em dia não valeu: %v", d)
	}
	// edição sobre algo excluído continua `gone`; excluir de novo continua inofensivo
	wantStatus(t, statuses(e.pushRes("", cursor,
		based(upsert("transaction", "tx1", expense("acc1", nil)), base),
		based(op("transaction", "tx1", "delete", nil), base))), "gone", "ok")
}

func TestBaseRevEdicoesEncadeadasNoMesmoLote(t *testing.T) {
	e := newEnv(t)
	base, cursor := seedTx(e)
	// três edições offline do mesmo documento: todas partem do rev que o aparelho tinha
	res := e.pushRes("", cursor,
		based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 1})), base),
		based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 2})), base),
		based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 3})), base),
		// criar e editar na mesma fila (base 0 = "não existe")
		based(upsert("transaction", "tx2", expense("acc1", nil)), 0),
		based(upsert("transaction", "tx2", expense("acc1", m{"notes": "editado"})), 0),
		based(op("transaction", "tx2", "delete", nil), 0),
	)
	wantStatus(t, statuses(res), "ok", "ok", "ok", "ok", "ok", "ok")
	d, rev, _ := e.at("", "tx1")
	if d["amount_cents"] != float64(3) || rev != revOf(res[2]) {
		t.Errorf("a última edição da cadeia deveria valer: %v rev %d", d, rev)
	}
	// a cadeia não esconde o outro aparelho: quem manda a base antiga DEPOIS disso é conflito
	wantStatus(t, statuses(e.pushRes("", cursor, based(upsert("transaction", "tx1", expense("acc1", nil)), base))), "stale")
}

func TestBaseRevRespostaPerdidaEReenvio(t *testing.T) {
	e := newEnv(t)
	base, cursor := seedTx(e)
	op1 := based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 2000})), base)
	first := e.pushRes("", cursor, op1) // aplicado; a resposta se perdeu e o app não soube o rev novo
	// o usuário edita de novo (ainda com a base antiga) e o app reenvia a fila: a 1ª é dup, a 2ª continua a cadeia
	op2 := based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 2000, "notes": "x"})), base)
	res := e.pushRes("", cursor, op1, op2)
	wantStatus(t, statuses(res), "dup", "ok")
	if revOf(res[0]) != revOf(first[0]) {
		t.Errorf("dup deveria devolver o rev do documento que a operação gravou: %v", res[0])
	}
	// lotes separados: o dup devolve o rev e o app regrava a base da operação seguinte
	op3 := based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 5})), revOf(res[1]))
	e.pushRes("", cursor, op3)
	dup := e.pushRes("", cursor, op3)
	wantStatus(t, statuses(dup), "dup")
	wantStatus(t, statuses(e.pushRes("", cursor, based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 6})), revOf(dup[0])))), "ok")

	// outro aparelho mudou o documento entre a aplicação e o reenvio: o dup não devolve rev e a seguinte é conflito
	_, rev, _ := e.at("", "tx1")
	op4 := based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 7})), rev)
	e.pushRes("", cursor, op4)
	wantStatus(t, e.push("", upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 8}))), "ok") // outro aparelho (app antigo)
	res = e.pushRes("", cursor, op4, based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 9})), rev))
	wantStatus(t, statuses(res), "dup", "stale")
	if _, ok := res[0]["rev"]; ok {
		t.Errorf("dup de documento que já mudou não pode devolver rev: %v", res[0])
	}
	if d, _, _ := e.at("", "tx1"); d["amount_cents"] != float64(8) {
		t.Errorf("a edição do outro aparelho foi sobrescrita: %v", d)
	}
	// exclusão aplicada com resposta perdida: o dup devolve o rev do tombstone
	_, rev, _ = e.at("", "tx1")
	del := based(op("transaction", "tx1", "delete", nil), rev)
	e.pushRes("", cursor, del)
	if res = e.pushRes("", cursor, del); res[0]["status"] != "dup" || revOf(res[0]) <= rev {
		t.Errorf("dup de exclusão: %v", res[0])
	}
}

func TestBaseRevClienteSemBaseRevSegueComoAntes(t *testing.T) {
	e := newEnv(t)
	base, cursor := seedTx(e)
	e.pushRes("", cursor, based(upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 2000})), base))
	// app antigo em cache: sem base_rev o último documento vence e a exclusão vence a edição
	wantStatus(t, e.pushAt(cursor, upsert("transaction", "tx1", expense("acc1", m{"amount_cents": 4}))), "ok")
	if d, _, _ := e.at("", "tx1"); d["amount_cents"] != float64(4) {
		t.Errorf("sem base_rev o último deveria vencer: %v", d)
	}
	wantStatus(t, e.push("", op("transaction", "tx1", "delete", nil)), "ok")
	if d, _, _ := e.at("", "tx1"); d != nil {
		t.Errorf("exclusão sem base_rev deveria valer: %v", d)
	}
	// base_rev negativo é lixo
	wantStatus(t, e.push("", based(upsert("transaction", "tx9", expense("acc1", nil)), -1)), "rejected: base_rev inválido")
	// operação inválida continua `rejected`, com ou sem base antiga
	wantStatus(t, e.push("", based(upsert("transaction", "tx8", expense("naoexiste", nil)), 0)), "rejected: conta inválida")
}

func TestBaseRevIsolamentoEntreUsuarios(t *testing.T) {
	e := newEnv(t)
	base, cursor := seedTx(e)
	bia := e.login("bia", "bia@x.com")
	// Bia usa os ids e os revs da Ana: cai nos documentos DELA (que não existem), nunca nos da Ana
	wantStatus(t, statuses(e.pushRes(bia, 0, based(op("transaction", "tx1", "delete", nil), base))), "ok")
	wantStatus(t, statuses(e.pushRes(bia, 0, based(upsert("account", "acc1", account("da Bia")), 0))), "ok")
	res := e.pushRes(bia, 0, based(upsert("account", "acc1", account("outra")), 0))
	wantStatus(t, statuses(res), "stale")
	if cur, _ := res[0]["data"].(map[string]any); cur["name"] != "da Bia" {
		t.Errorf("stale devolveu documento de outro usuário: %v", res[0])
	}
	if d, rev, _ := e.at("", "tx1"); d == nil || rev != base {
		t.Errorf("Bia mexeu no lançamento da Ana: %v rev %d", d, rev)
	}
	if d, _, _ := e.at("", "acc1"); d["name"] != "A" {
		t.Errorf("Bia mexeu na conta da Ana: %v", d)
	}
	_ = cursor
}

// Limitação (1) de docs/02 antes da #26: com o cursor atrás da própria escrita, o aparelho era tratado como cópia
// antiga da regra que ele mesmo gravou e afrouxá-la (tirar/adiar a data final, reativar) era desfeito em silêncio.
func TestBaseRevAfrouxarAPropriaRegraComCursorAtras(t *testing.T) {
	e := newEnv(t)
	cursor := seedRule(e)
	_, base, _ := e.at("", "rec1")
	r1 := e.pushRes("", cursor, based(upsert("recurrence", "rec1", rec(m{"end_date": "2026-06-30", "active": false})), base))
	wantStatus(t, statuses(r1), "ok")
	// o pull seguinte não completou: o cursor continua antes da escrita; a base é o rev que o push devolveu
	r2 := e.pushRes("", cursor,
		based(upsert("recurrence", "rec1", rec(m{"generated_until": "2026-06-30"})), revOf(r1[0])),
		occ("tx-ago", "2026-08-10", nil))
	wantStatus(t, statuses(r2), "ok", "ok")
	e.wantRule("tirar a data final e reativar", nil, true, "2026-06-30")
	// outro lote do mesmo envio: adiar
	r3 := e.pushRes("", cursor, based(upsert("recurrence", "rec1", rec(m{"end_date": "2026-09-30"})), revOf(r2[0])))
	wantStatus(t, statuses(r3), "ok")
	wantStatus(t, statuses(e.pushRes("", cursor, based(upsert("recurrence", "rec1", rec(m{"end_date": "2026-12-31"})), revOf(r3[0])))), "ok")
	e.wantRule("adiar", "2026-12-31", true, "2027-01-10")
}

// Repetição editada num aparelho e estendida automaticamente em outro: a regravação da regra feita sobre a cópia antiga
// não é aplicada (nem `generated_until`, nem os outros campos): o app descarta e estende de novo sobre a regra atual.
func TestBaseRevExtensaoSobreCopiaAntigaNaoSobrescreveARegra(t *testing.T) {
	e := newEnv(t)
	b := seedRule(e)
	_, base, a := e.at("", "rec1")
	wantStatus(t, statuses(e.pushRes("", a, based(upsert("recurrence", "rec1", rec(m{"description": "Aluguel novo", "amount_cents": 12000, "end_date": "2026-06-30"})), base))), "ok")

	res := e.pushRes("", b,
		occ("tx-b1", "2027-02-10", nil), // além do encerramento: barrada pelo cursor, como antes
		occ("tx-b2", "2026-05-10", nil),
		based(upsert("recurrence", "rec1", rec(m{"generated_until": "2027-02-10"})), base))
	wantStatus(t, statuses(res), "conflict", "ok", "stale")
	r, _, _ := e.at("", "rec1")
	if r["description"] != "Aluguel novo" || r["amount_cents"] != float64(12000) || r["end_date"] != "2026-06-30" || r["generated_until"] != "2027-01-10" {
		t.Errorf("a extensão da cópia antiga sobrescreveu a regra: %v", r)
	}
	if cur, _ := res[2]["data"].(map[string]any); cur["description"] != "Aluguel novo" {
		t.Errorf("stale deveria trazer a regra atual: %v", res[2])
	}
}

// Mutação que sobrevivia no review do PR #38: a exclusão aplicada devolve o rev que deixou no documento (o do tombstone);
// a exclusão sem efeito (já excluído, ou desconhecido) não grava nada e não devolve rev.
func TestBaseRevExclusaoAplicadaDevolveORev(t *testing.T) {
	e := newEnv(t)
	base, cursor := seedTx(e)
	res := e.pushRes("", cursor, based(op("transaction", "tx1", "delete", nil), base))
	wantStatus(t, statuses(res), "ok")
	ch, after, _ := e.pull("", cursor)
	var tomb int64
	for _, c := range ch {
		if c.ID == "tx1" && c.Deleted {
			tomb = c.Rev
		}
	}
	if tomb == 0 || revOf(res[0]) != tomb {
		t.Errorf("exclusão aplicada: rev %d na resposta, tombstone com rev %d", revOf(res[0]), tomb)
	}
	again := e.pushRes("", cursor, based(op("transaction", "tx1", "delete", nil), base), based(op("transaction", "nunca", "delete", nil), 0))
	wantStatus(t, statuses(again), "ok", "ok")
	if revOf(again[0]) != 0 || revOf(again[1]) != 0 {
		t.Errorf("exclusão sem efeito não deveria devolver rev: %v", again)
	}
	if _, now, _ := e.pull("", cursor); now != after {
		t.Errorf("exclusão sem efeito gravou algo: cursor %d → %d", after, now)
	}
}
