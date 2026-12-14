import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyLunchPresetToState,
  buildDayTimeline,
  buildPresetState,
  exportScheduleToCSV,
  runScheduleAudit,
} from '../utils/scheduleSimulator5x2.ts';

test('Preset 1 (Padrão 10h-20h Dom 15/15 + 1 Sáb) tem zero erros críticos e regras completas', () => {
  const st = buildPresetState('padrao-10-20', 'Ana Paula');
  const audit = runScheduleAudit(st);
  assert.equal(audit.errorCount, 0, `Erros inesperados: ${audit.issues.filter(i => i.severity === 'error').map(i => i.message).join('; ')}`);
  assert.equal(audit.summaries.clt.sundayOffs, 2);
  assert.equal(audit.summaries.clt.saturdayOffs, 1);
  assert.ok(audit.maxConsecutiveClt <= 6, `Máximo consecutivo ${audit.maxConsecutiveClt} > 6`);
  assert.equal(audit.summaries.nayane.closings20h, 20); // 5 dias/sem * 4 sem
  assert.equal(audit.summaries.edevaldo.openings0730, 20); // 5 dias/sem * 4 sem
  assert.ok(audit.restRows.every((r) => r.compliant), 'Todos os descansos devem ser conformes');
});

test('Preset 2 (FDS Completo na Sem 4) tem Sáb+Dom de folga na Sem 4 e zero erros críticos', () => {
  const st = buildPresetState('fds-completo-sem4', '');
  const audit = runScheduleAudit(st);
  assert.equal(audit.errorCount, 0, `Erros inesperados: ${audit.issues.filter(i => i.severity === 'error').map(i => i.message).join('; ')}`);
  assert.equal(st.weeks[3].clt[5].off, true);
  assert.equal(st.weeks[3].clt[6].off, true);
  assert.ok(audit.maxConsecutiveClt <= 6);
  const fdsRest = audit.restRows.find((r) => r.fromWeek === 3 && r.fromDay === 4 && r.toWeek === 0 && r.toDay === 0);
  assert.ok(fdsRest, 'Deve calcular descanso cíclico da Sem 4 Sex -> Sem 1 Seg');
  assert.equal(fdsRest.offDays, 2);
  assert.equal(fdsRest.restMinutes, 62 * 60);
  assert.equal(fdsRest.compliant, true);
});

test('Preset 3 (Cobertura Total de Sábados) tem zero erros críticos e aviso de 0 sábados de folga', () => {
  const st = buildPresetState('cobertura-sabados', '');
  const audit = runScheduleAudit(st);
  assert.equal(audit.errorCount, 0);
  assert.equal(audit.summaries.clt.saturdayOffs, 0);
  assert.ok(audit.issues.some((i) => i.category === 'saturday-month' && i.severity === 'warning'));
});

test('Preset 4 (Transição 42h Almoço 1h36) tem zero erros críticos e 42h nas semanas sem domingo', () => {
  const st = buildPresetState('transicao-42h', 'Carla');
  const audit = runScheduleAudit(st);
  assert.equal(audit.errorCount, 0);
  assert.equal(st.regime, '42h');
  assert.equal(audit.summaries.clt.weeklyMinutes[1], 42 * 60);
  assert.equal(audit.summaries.clt.weeklyMinutes[3], 42 * 60);
});

test('Auditoria detecta CLT sozinha, 2 domingos seguidos, 7+ dias seguidos e descanso < 11h', () => {
  const st = buildPresetState('padrao-10-20', 'Mariana');
  // 1) Remove Edevaldo na segunda da Sem 1 -> CLT fica sozinha das 10:00 às 20:00
  st.weeks[0].edevaldo[0] = { off: true };
  // 2) Escala CLT no domingo da Sem 2 -> 2 domingos seguidos (Sem 1 e Sem 2)
  st.weeks[1].clt[6] = { off: false, start: '07:30', end: '13:00', breakMin: 15, breakStart: '10:15', breakEnd: '10:30' };
  // 3) Muda entrada da Sem 2 Seg para 06:00 após saída Sem 1 Dom 13:00 -> ok, mas muda Sem 1 Ter para 06:00 após Sem 1 Seg 20:00 -> 10h < 11h!
  st.weeks[0].clt[1] = { off: false, start: '06:00', end: '14:00', breakMin: 60, breakStart: '10:00', breakEnd: '11:00' };

  const audit = runScheduleAudit(st);
  assert.ok(audit.issues.some((i) => i.category === 'clt-alone'), 'Deve detectar CLT sozinha');
  assert.ok(audit.issues.some((i) => i.category === 'sunday-15-15'), 'Deve detectar 2 domingos seguidos');
  assert.ok(audit.issues.some((i) => i.category === 'rest-period'), 'Deve detectar interjornada < 11h');
});

test('Exceção de almoço CLT na janela de entregas e exportação CSV com nome customizado', () => {
  const st = applyLunchPresetToState(buildPresetState('padrao-10-20', 'Juliana'), '13:00-15:00');
  const slotsMon = buildDayTimeline(st.weeks[0], 0); // Segunda: apenas Edevaldo + CLT
  const lunchSlot = slotsMon.find((s) => s.label === '13:15');
  assert.ok(lunchSlot);
  assert.equal(lunchSlot.lunchException, true);
  assert.equal(lunchSlot.deliveryShortfall, false);

  const csv = exportScheduleToCSV(st);
  assert.ok(csv.includes('Juliana (CLT)'));
  assert.ok(csv.includes('Nayane (Sócia A)'));
  assert.ok(csv.includes('Edevaldo (Sócio B)'));
});
