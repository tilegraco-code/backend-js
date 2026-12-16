// La rutina que reserva turnos manda sobre los datos que se piden. Funciones puras.
//
// Antes los datos estaban en dos lados (la Agenda y la rutina) y no se sabía cuál valía. Regla:
// - con una rutina prendida que reserva, qué se pide y en qué orden lo define la rutina;
// - sin ninguna, el Buddy reserva en la charla con la config guardada en la agenda (como siempre).
// La Agenda solo define quién atiende, cuándo y con qué reglas.
import { coverageOptions, type AppointmentConfig } from '../schemas/appointment-config';
import type { RoutineDefinition, RoutineInput } from '../schemas/routine';

/** ¿Esta rutina reserva turnos? */
export function booksAppointments(def: RoutineDefinition): boolean {
  return def.nodes.some((n) => n.kind === 'tool' && n.native_tool === 'reservar_turno');
}

/** La agenda con los datos que se pidieron de verdad (claves), en vez de los guardados en ella. */
export function withAskedData(config: AppointmentConfig, asked: Iterable<string>): AppointmentConfig {
  const keys = new Set(asked);
  return {
    ...config,
    identity: keys.has('dni') ? 'dni' : 'chat',
    modules: { ...config.modules, coverage: keys.has('cobertura') },
    patient_fields: [],
  };
}

/** La agenda según sus rutinas de reserva. Sin ninguna, queda igual. */
export function applyBookingRoutines(config: AppointmentConfig, defs: RoutineDefinition[]): AppointmentConfig {
  const booking = defs.filter(booksAppointments);
  if (!booking.length) return config;
  const asked = booking.flatMap((d) =>
    d.nodes.flatMap((n) => (n.kind === 'ask' ? n.fields.map((f) => f.var) : n.kind === 'coverage' ? ['cobertura'] : [])),
  );
  return withAskedData(config, asked);
}

/**
 * Rutina pre-armada para sacar turnos. Es una rutina común: el dueño la edita, la apaga o la borra.
 * El DNI y la cobertura van según el rubro y lo que haya cargado.
 */
export function bookingTemplate(config: AppointmentConfig): RoutineInput {
  const nodes: RoutineDefinition['nodes'] = [{ id: 'inicio', kind: 'start', position: { x: 0, y: 0 } }];
  const add = (n: RoutineDefinition['nodes'][number]) => nodes.push({ ...n, position: { x: 0, y: nodes.length * 150 } });

  add({
    id: 'que_necesita',
    kind: 'ask',
    fields: [
      { var: 'que_necesita', label: config.template === 'health' ? 'Qué necesita hacerse' : 'Qué servicio quiere', type: 'text' },
      { var: 'dia', label: 'Para qué día', type: 'text', hint: 'si no tiene preferencia, poné: lo antes posible' },
    ],
  });
  add({ id: 'horarios', kind: 'tool', native_tool: 'buscar_turnos', save_as: 'horario' });
  add({
    id: 'datos',
    kind: 'ask',
    fields: [
      { var: 'nombre', label: 'Nombre y apellido', type: 'text' },
      ...(config.identity === 'dni' ? [{ var: 'dni', label: 'DNI', type: 'text' as const }] : []),
    ],
  });
  if (coverageOptions(config).length && config.coverage.insurers.length) add({ id: 'cobertura', kind: 'coverage' });
  add({ id: 'reservar', kind: 'tool', native_tool: 'reservar_turno', save_as: 'turno' });
  add({
    id: 'confirmar',
    kind: 'reply',
    instruction: 'Confirmale el turno: qué se hace, con quién, día, hora y código. Decile que guarde el código por si lo quiere cambiar o cancelar.',
  });

  return {
    name: 'Sacar turno',
    trigger:
      'Quiere sacar un turno, o pregunta si hay turnos u horarios disponibles. No si quiere consultar, cambiar o cancelar un turno que ya tiene.',
    enabled: true,
    definition: { nodes, edges: nodes.slice(1).map((n, i) => ({ from: nodes[i].id, to: n.id })) },
  };
}
