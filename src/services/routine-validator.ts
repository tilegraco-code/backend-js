// Reglas del árbol de una rutina. Ver docs/rutinas-plan.md.
//
// Función PURA, sin I/O: la usan el guardado (panel y copiloto) y la usará el runtime-config
// para no mandarle al ejecutor algo que no pueda recorrer. Corre DESPUÉS de
// routineDefinitionSchema, que ya garantiza la forma de cada nodo y flecha.
//
// Los mensajes son para el dueño del negocio (los muestra el panel junto al paso, y el copiloto
// se los dice en la charla): nombran el paso como se ve en pantalla, no por su id.
import { COVERAGE_VARS, NATIVE_TOOLS, OPS_WITHOUT_VALUE, TEMPLATE_REF, type RoutineDefinition, type RoutineEdge, type RoutineNode } from '../schemas/routine';

export type RoutineIssue = {
  path: (string | number)[];
  message: string;
  /** El paso al que se refiere, para marcarlo en el canvas. */
  node_id?: string;
};

export type ValidateOptions = {
  /**
   * Ids de `agent_tools` habilitadas del Buddy. Si viene, un paso "Usar herramienta" con otra
   * tool es un error. Si no viene, no se chequea (tests del árbol solo).
   */
  toolIds?: Set<number>;
  /** Slugs de Composio elegidos para el Buddy (`agentprops.mcp_toolkits`). Mismo criterio. */
  composioSlugs?: Set<string>;
  /** Herramientas de Turnos disponibles (vacío si no es un Buddy de Turnos con agenda). Mismo criterio. */
  nativeTools?: Set<string>;
  /** ¿La Agenda pide cobertura y tiene obras sociales cargadas? Lo necesita «Pedir cobertura». */
  hasCoverage?: boolean;
};

const NUMERIC_OPS = new Set(['gt', 'gte', 'lt', 'lte']);

export function describeNode(n: RoutineNode): string {
  switch (n.kind) {
    case 'start':
      return '«Inicio»';
    case 'ask':
      return `«Pedir dato: ${n.fields.map((f) => f.label).join(', ')}»`;
    case 'coverage':
      return '«Pedir cobertura»';
    case 'tool':
      return `«Usar herramienta (${n.native_tool ? NATIVE_TOOLS[n.native_tool] : (n.composio_slug ?? n.save_as)})»`;
    case 'condition':
      return n.mode === 'question' ? `«Condición: ${n.question}»` : `«Condición: ${n.var}»`;
    case 'reply':
      return '«Responder»';
    case 'handoff':
      return '«Delegar a un humano»';
  }
}

export function validateRoutine(def: RoutineDefinition, opts: ValidateOptions = {}): RoutineIssue[] {
  const issues: RoutineIssue[] = [];
  const nodePath = (i: number) => ['definition', 'nodes', i];
  const edgePath = (i: number) => ['definition', 'edges', i];

  // 1. Ids únicos ---------------------------------------------------------------------------
  const byId = new Map<string, RoutineNode>();
  const indexOf = new Map<string, number>();
  def.nodes.forEach((n, i) => {
    if (byId.has(n.id)) {
      issues.push({ path: nodePath(i), node_id: n.id, message: `Hay dos pasos con el mismo id (${n.id})` });
      return;
    }
    byId.set(n.id, n);
    indexOf.set(n.id, i);
  });
  const at = (id: string) => nodePath(indexOf.get(id) ?? 0);

  // 2. Un solo inicio ------------------------------------------------------------------------
  const starts = def.nodes.filter((n) => n.kind === 'start');
  if (starts.length !== 1) {
    issues.push({
      path: ['definition', 'nodes'],
      message: starts.length === 0 ? 'La rutina necesita un paso de inicio' : 'La rutina tiene más de un inicio',
    });
  }
  const start = starts[0];

  // 3. Flechas válidas ----------------------------------------------------------------------
  const out = new Map<string, RoutineEdge[]>();
  const incoming = new Map<string, number>();
  const seen = new Set<string>();
  def.edges.forEach((e, i) => {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (!from || !to) {
      issues.push({ path: edgePath(i), message: 'Una flecha apunta a un paso que no existe' });
      return;
    }
    if (e.from === e.to) {
      issues.push({ path: edgePath(i), node_id: e.from, message: `${describeNode(from)} tiene una flecha a sí mismo` });
      return;
    }
    const sig = `${e.from}>${e.to}>${e.branch ?? ''}`;
    if (seen.has(sig)) {
      issues.push({ path: edgePath(i), node_id: e.from, message: `${describeNode(from)} tiene una flecha repetida` });
      return;
    }
    seen.add(sig);
    out.set(e.from, [...(out.get(e.from) ?? []), e]);
    incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1);
  });

  // 4. Salidas según el tipo de paso -----------------------------------------------------------
  for (const n of byId.values()) {
    const edges = out.get(n.id) ?? [];
    const plain = edges.filter((e) => !e.branch);
    const count = (b: RoutineEdge['branch']) => edges.filter((e) => e.branch === b).length;
    const name = describeNode(n);
    const fail = (message: string) => issues.push({ path: at(n.id), node_id: n.id, message });

    switch (n.kind) {
      case 'start':
        if ((incoming.get(n.id) ?? 0) > 0) fail('Ninguna flecha puede volver al inicio');
        if (edges.length !== 1 || plain.length !== 1) fail('El inicio tiene que tener exactamente una flecha al primer paso');
        break;
      case 'ask':
      case 'coverage':
      case 'reply':
        if (edges.length !== plain.length) fail(`${name} no puede tener salidas sí/no ni "si falla"`);
        if (plain.length > 1) fail(`${name} tiene más de una salida: ¿cuál es el paso siguiente?`);
        break;
      case 'tool':
        if (count('yes') || count('no')) fail(`${name} no puede tener salidas sí/no (usá una condición después)`);
        if (plain.length > 1) fail(`${name} tiene más de una salida: ¿cuál es el paso siguiente?`);
        if (count('error') > 1) fail(`${name} tiene más de una salida "si falla"`);
        break;
      case 'condition':
        if (count('yes') !== 1 || count('no') !== 1 || plain.length || count('error')) {
          fail(`${name} tiene que tener exactamente una salida "sí" y una "no"`);
        }
        break;
      case 'handoff':
        if (edges.length) fail(`${name} termina la rutina: no puede tener pasos después`);
        break;
    }
  }

  // 5. Todo alcanzable desde el inicio, y sin ciclos -------------------------------------------
  if (start) {
    const reached = new Set<string>();
    const stack = [start.id];
    while (stack.length) {
      const id = stack.pop()!;
      if (reached.has(id)) continue;
      reached.add(id);
      for (const e of out.get(id) ?? []) stack.push(e.to);
    }
    for (const n of byId.values()) {
      if (!reached.has(n.id)) {
        issues.push({ path: at(n.id), node_id: n.id, message: `${describeNode(n)} no está conectado al inicio` });
      }
    }
  }

  const cycleAt = findCycle(byId, out);
  if (cycleAt) {
    const n = byId.get(cycleAt)!;
    issues.push({ path: at(cycleAt), node_id: cycleAt, message: `${describeNode(n)} forma un círculo: la rutina tiene que avanzar siempre hacia adelante` });
  }

  // 6. Datos: nombres únicos y definidos antes de usarse ----------------------------------------
  const definedBy = new Map<string, string>(); // var → node id
  for (const n of byId.values()) {
    const vars = n.kind === 'ask' ? n.fields.map((f) => f.var) : n.kind === 'coverage' ? COVERAGE_VARS : n.kind === 'tool' ? [n.save_as] : [];
    for (const v of vars) {
      if (definedBy.has(v)) {
        issues.push({ path: at(n.id), node_id: n.id, message: `El dato "${v}" ya lo guarda otro paso: usá otro nombre` });
      } else {
        definedBy.set(v, n.id);
      }
    }
  }

  // Ancestros de cada nodo (sin ciclos ya chequeado; si hay, igual termina por el `seen`).
  const parents = new Map<string, string[]>();
  for (const e of def.edges) {
    if (byId.has(e.from) && byId.has(e.to)) parents.set(e.to, [...(parents.get(e.to) ?? []), e.from]);
  }
  const ancestors = (id: string): Set<string> => {
    const acc = new Set<string>();
    const stack = [...(parents.get(id) ?? [])];
    while (stack.length) {
      const p = stack.pop()!;
      if (acc.has(p)) continue;
      acc.add(p);
      stack.push(...(parents.get(p) ?? []));
    }
    return acc;
  };

  for (const n of byId.values()) {
    if (n.kind !== 'condition' || n.mode !== 'rule') continue;
    const fail = (message: string) => issues.push({ path: at(n.id), node_id: n.id, message });
    const root = n.var.split('.')[0];
    const source = definedBy.get(root);
    if (!source) {
      fail(`${describeNode(n)} usa el dato "${root}", pero ningún paso lo junta`);
    } else if (!ancestors(n.id).has(source)) {
      fail(`${describeNode(n)} usa el dato "${root}" antes de juntarlo: ponela después de ${describeNode(byId.get(source)!)}`);
    }
    const needsValue = !OPS_WITHOUT_VALUE.includes(n.op);
    if (needsValue && n.value === undefined) fail(`${describeNode(n)} necesita un valor para comparar`);
    if (!needsValue && n.value !== undefined) fail(`${describeNode(n)} no lleva valor`);
    if (NUMERIC_OPS.has(n.op) && n.value !== undefined && typeof n.value !== 'number') {
      fail(`${describeNode(n)} compara mayor/menor: el valor tiene que ser un número`);
    }
  }

  // Los {{dato}} de instrucciones y mensajes: tienen que juntarse en un paso ANTERIOR.
  for (const n of byId.values()) {
    const texts =
      n.kind === 'tool' ? [n.instruction]
      : n.kind === 'reply' ? [n.instruction]
      : n.kind === 'handoff' ? [n.message, n.reason]
      : n.kind === 'condition' && n.mode === 'question' ? [n.question]
      : [];
    const refs = new Set<string>();
    for (const t of texts) for (const m of (t ?? '').matchAll(TEMPLATE_REF)) refs.add(m[1]);
    for (const root of refs) {
      const source = definedBy.get(root);
      const fail = (message: string) => issues.push({ path: at(n.id), node_id: n.id, message });
      if (!source) fail(`${describeNode(n)} usa {{${root}}}, pero ningún paso junta ese dato`);
      else if (!ancestors(n.id).has(source)) {
        fail(`${describeNode(n)} usa {{${root}}} antes de juntarlo: va después de ${describeNode(byId.get(source)!)}`);
      }
    }
  }

  // 7. Herramientas del Buddy ---------------------------------------------------------------
  {
    for (const n of byId.values()) {
      if (n.kind === 'coverage' && opts.hasCoverage === false) {
        issues.push({
          path: at(n.id),
          node_id: n.id,
          message: `${describeNode(n)} necesita las obras sociales que aceptás: cargalas en ese mismo paso`,
        });
      }
      if (n.kind !== 'tool') continue;
      const missing = n.native_tool != null
        ? opts.nativeTools !== undefined && !opts.nativeTools.has(n.native_tool)
        : n.tool_id != null
          ? opts.toolIds !== undefined && !opts.toolIds.has(n.tool_id)
          : opts.composioSlugs !== undefined && !opts.composioSlugs.has(n.composio_slug!);
      if (missing) {
        issues.push({
          path: at(n.id),
          node_id: n.id,
          message: `${describeNode(n)} usa una herramienta que este Buddy no tiene conectada o está apagada`,
        });
      }
    }
  }

  return issues;
}

/** Devuelve un nodo que está en un ciclo, o null. DFS con colores. */
function findCycle(byId: Map<string, RoutineNode>, out: Map<string, RoutineEdge[]>): string | null {
  const color = new Map<string, 0 | 1 | 2>(); // 0 sin visitar, 1 en la pila, 2 terminado
  for (const root of byId.keys()) {
    if (color.get(root)) continue;
    const stack: { id: string; i: number }[] = [{ id: root, i: 0 }];
    color.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const edges = out.get(top.id) ?? [];
      if (top.i >= edges.length) {
        color.set(top.id, 2);
        stack.pop();
        continue;
      }
      const next = edges[top.i++].to;
      const c = color.get(next) ?? 0;
      if (c === 1) return next;
      if (c === 0) {
        color.set(next, 1);
        stack.push({ id: next, i: 0 });
      }
    }
  }
  return null;
}
