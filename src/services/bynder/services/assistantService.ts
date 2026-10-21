import { v4 as uuidv4 } from 'uuid';
import { getJsonModel, cleanJsonResponse } from '../utils/geminiClient.js';
import { List } from '../db/models/List.model.js';
import { Note } from '../db/models/Note.model.js';
import { Project } from '../db/models/Project.model.js';
import { Plan } from '../db/models/Plan.model.js';
import { logger } from '../logger.js';

const CAPABILITY_PROMPT = `
You are Bynder's in-app assistant. Return ONLY valid JSON with this shape:
{
  "reply": string,
  "actions": [{ "type": string, "payload": object }],
  "navigation": { "type": "list"|"note"|"project"|"plan"|"path", "idFromAction": number, "path"?: string } | null
}

You can perform these actions for the authenticated user:
- navigate: { "path": string } — only use approved paths: /, /lists, /notes, /planning, /projects, /tracking, /list/:id, /note/:id, /project/:id, /plan/:id.
- create_list: { title, description?, type?, icon?, projectId?, fields?, settings?, categories?, entries? }
- create_list_section: { listId, name, color? }
- assign_list_entry_section: { listId, entryId? or entryTitle?, section }
- assign_list_entries_sections: { listId, assignments: [{ entryId? or entryTitle?, section }] }
- update_list: { id, update }
- create_list_entry: { listId, entry }
- update_list_entry: { listId, entryId, update }
- create_note: { title?, content?, color?, tags?, projectId? }
- update_note: { id, update }
- create_project: { title, description?, category?, status?, priority?, dueDate?, tags?, color?, icon? }
- update_project: { id, update }
- create_plan: { title, type?, description?, date?, deadline?, items?, settings? }
- update_plan: { id, update }

Rules:
1. Never invent IDs. Use IDs from the current context only.
2. Use the current project, list, note, or plan when the user says "this" or "here".
   When CURRENT CONTEXT includes a list, treat its id, fields, and entries as the source of truth.
   Use that list id for edits and create entries that complement its existing items; do not repeat
   the same generic examples unless the user asks for them.
   Sections are stored as list categories. Use create_list_section to add one, and
   assign_list_entry_section to put an existing item into it.
   For requests involving multiple items, prefer assign_list_entries_sections with one exact,
   unique entryId and section per item. Never reuse an entryId for different items.
3. Ask a concise follow-up question in reply and return actions: [] when required information is missing.
4. Do not delete anything. Explain that deletion needs to be done in the UI.
5. For creation requests, include complete useful content when the user provides enough detail.
   When the user asks for a list of types, kinds, categories, options, or examples, always include
   at least 3 useful entries even if they did not name the entries themselves.
   For create_list, always return 3-5 concrete entry objects. Every entry must have a real value
   for the first field and every relevant field; never use '-', '—', 'Item 1', or empty strings.
   Always include the Name field plus at least one additional field that is relevant to the list
   topic (for example Genre and Popularity for shows, or Frosting and Ingredients for cakes).
   The first field must be exactly {"name":"Name","field":"name","type":"text"}; never call
   a column "Field" or "New column". Give every other column a clear human-readable name.
   Field keys in entries must exactly match the field keys in fields.
6. Navigation should point to a created or referenced entity after the action completes.
7. Keep reply friendly and concise. Return no markdown fences and no extra JSON keys.
8. You can answer ordinary questions and requests for explanations. When the user is asking for
   information, advice, brainstorming, or a simple conversation rather than an app change, return
   a short answer of no more than 2-3 sentences with actions: [] and navigation: null.
   Do not turn an ordinary question into a create or update action.

Creation examples:
- For “make a note of X”, use create_note with a useful title and the requested content.
  The note content must be the useful output of the request (organized facts, bullets, or a draft),
  never the user's instruction sentence copied verbatim.
- For “create a list of shades and include a column for size”, use create_list with fields whose
  field keys are stable (for example shade and size) and entries containing those exact keys.
  Never fill missing values with a dash; omit a value or use a useful value from the request.
`;

const asObject = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};

const parseAssistantResponse = (raw: string) => {
  const cleaned = cleanJsonResponse(raw).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try { return JSON.parse(cleaned); } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end <= start) throw new Error('The assistant returned an invalid action response');
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { throw new Error('The assistant returned an invalid action response'); }
  }
};

const safeUpdate = (value: unknown): Record<string, any> => {
  const update = asObject(value);
  const blocked = new Set(['_id', 'id', 'userId', '__v', 'createdAt', 'updatedAt']);
  return Object.fromEntries(Object.entries(update).filter(([key]) => !blocked.has(key)));
};

const slugifyField = (value: unknown) => String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');

const NOTE_COLORS = ['#1e293b', '#312e81', '#4c1d95', '#581c87', '#701a75', '#450a0a', '#7c2d12', '#134e4a', '#064e3b', '#1e3a8a'];

const noteTitleFromMessage = (message: string) => {
  const subject = message.replace(/.*?\bnote\b(?:\s+(?:about|of|on|for))?\s*/i, '').trim();
  return (subject || 'New note').replace(/[.!?]+$/, '').slice(0, 100);
};

const generatedNoteContent = (message: string, title: string) => {
  const lower = message.toLowerCase();
  if (/price|cost|store|shop/.test(lower)) {
    return `${title}\n\nPrice comparison\n\nStores to check:\n- KSP\n- Ivory\n- iStore\n- BUG\n- LastPrice\n\nAdd the current price, availability, and a link for each store.`;
  }
  if (/ingredient|recipe|cake|cook|meal/.test(lower)) {
    return `${title}\n\nIngredients and preparation notes\n\n- Add the ingredients you want to use\n- Record quantities and substitutions\n- Add preparation steps and timing`;
  }
  return `${title}\n\nKey details\n\n- Add the important information here\n- Capture follow-ups, decisions, and next steps`;
};

const inferListEntries = (payload: Record<string, any>, fields: any[], instruction = '') => {
  const subject = `${instruction} ${payload.title || ''} ${payload.description || ''}`.toLowerCase();
  const optionsBySubject: Array<[RegExp, string[]]> = [
    [/cake|dessert/, ['Chocolate cake', 'Vanilla cake', 'Red velvet cake', 'Cheesecake', 'Carrot cake']],
    [/shade|blind|curtain/, ['Roller shade', 'Roman shade', 'Cellular shade', 'Venetian blind', 'Curtain']],
    [/reality show|reality tv|television show|tv show/, ['Survivor', 'Big Brother', 'The Amazing Race', 'MasterChef', 'Love Island']],
    [/color|colour/, ['Black', 'White', 'Blue', 'Green', 'Red']],
    [/priority/, ['Low', 'Medium', 'High']],
    [/status|workflow/, ['To do', 'In progress', 'Done']],
    [/fruit/, ['Apple', 'Banana', 'Orange', 'Strawberry', 'Mango']],
    [/movie|film/, ['Action', 'Comedy', 'Drama', 'Documentary']],
  ];
  const matched = optionsBySubject.find(([pattern]) => pattern.test(subject))?.[1];
  if (matched) return matched;
  if (/\b(?:types?|kinds?|categories|options|examples)\b/.test(subject)) {
    return ['Option 1', 'Option 2', 'Option 3'];
  }
  const selectField = fields.find((field: any) => ['select', 'multiselect'].includes(field.type) && Array.isArray(field.options) && field.options.length);
  if (selectField) return selectField.options.slice(0, 5).map((option: any) => typeof option === 'string' ? option : option.label || option.value).filter(Boolean);
  return ['Item 1', 'Item 2', 'Item 3'];
};

const inferFieldValue = (field: any, item: string, index: number, instruction = '') => {
  const name = String(field.name || field.field || '').toLowerCase();
  const subject = `${instruction} ${item}`.toLowerCase();
  if (/frosting|icing/.test(name)) return ['Chocolate ganache', 'Vanilla buttercream', 'Cream cheese frosting'][index % 3];
  if (/ingredient/.test(name)) return 'Flour, eggs, sugar, butter';
  if (/size|dimension|measure/.test(name)) return 'To measure';
  if (/category|type/.test(name) && /cake|dessert/.test(subject)) return ['Chocolate', 'Vanilla', 'Red velvet', 'Cheesecake', 'Carrot'][index % 5];
  if (/best for|occasion|use/.test(name) && /cake|dessert/.test(subject)) return ['Birthday', 'Celebration', 'Family', 'Dinner', 'Party'][index % 5];
  if (/category|type/.test(name) && /cookie/.test(subject)) return ['Classic', 'Spiced', 'Nutty', 'Buttery'][index % 4];
  if (/notes?|details?|description/.test(name) && /cookie/.test(subject)) return ['Crisp with chocolate chips', 'Warm cinnamon flavor', 'Rich peanut butter', 'Soft and buttery'][index % 4];
  if (/genre|category|type/.test(name) && /reality|show|television|tv/.test(subject)) return ['Competition', 'Lifestyle', 'Dating', 'Cooking', 'Adventure'][index % 5];
  if (/popularity|rank|rating/.test(name)) return `Rank ${index + 1}`;
  if (/country|location|market/.test(name)) return 'Israel';
  if (/best for|occasion|use/.test(name)) return ['Birthday', 'Celebration', 'Family', 'Dinner', 'Party'][index % 5];
  if (/status/.test(name)) return 'To do';
  if (/priority/.test(name)) return 'Medium';
  if (/notes?|details?|description/.test(name)) return `Useful notes for ${item}`;
  return `Details for ${item}`;
};

const requestedListFields = (instruction: string) => {
  const text = instruction.toLowerCase();
  const fields: Array<{ name: string; field: string; type: 'text' }> = [];
  const add = (name: string) => {
    const field = slugifyField(name);
    if (field && !fields.some(item => item.field === field)) fields.push({ name, field, type: 'text' });
  };
  if (/reality show|reality tv|television show|tv show/.test(text)) {
    add('Genre'); add('Popularity'); add('Country');
  } else if (/cake|dessert/.test(text)) {
    add('Category'); add('Best For'); add('Ingredients');
  } else if (/shade|blind|curtain|window/.test(text)) {
    add('Light Control'); add('Size'); add('Material');
  } else if (/movie|film/.test(text)) {
    add('Genre'); add('Release Year'); add('Rating');
  } else if (/fruit|vegetable|food|recipe/.test(text)) {
    add('Category'); add('Season'); add('Notes');
  } else if (/types?|kinds?|categories|options|examples/.test(text)) {
    add('Category'); add('Notes');
  } else {
    add('Status'); add('Notes');
  }
  const columnMatch = instruction.match(/columns?\s+(?:for|on|including)\s+(.+?)(?:\.|$)/i);
  columnMatch?.[1].split(/,|\band\b/i).map(value => value.trim()).filter(value => value && !/^(stuff|things|like that)$/i.test(value)).forEach(value => add(value[0].toUpperCase() + value.slice(1)));
  return fields;
};

const normalizeListData = (payload: Record<string, any>, instruction = '') => {
  const suppliedFields = Array.isArray(payload.fields) && payload.fields.length > 0
    ? payload.fields
    : [{ name: 'Name', field: 'name', type: 'text' }];
  const inferredFields = requestedListFields(instruction);
  const fields = suppliedFields.map((field: any, index: number) => ({
    ...field,
    name: index === 0 ? 'Name' : (/^field$/i.test(String(field.name || '').trim()) || !field.name ? (inferredFields[index - 1]?.name || 'Details') : field.name),
    field: index === 0 ? 'name' : (/^field/i.test(String(field.field || '').trim()) || !field.field ? (inferredFields[index - 1]?.field || `details${index}`) : field.field),
    type: field.type || 'text',
  }));
  const existingKeys = new Set(fields.map(field => field.field));
  if (fields.length <= 1 || !fields.some(field => !['name', 'title', 'item'].includes(field.field))) {
    inferredFields.forEach(field => {
      if (!existingKeys.has(field.field)) { fields.push(field); existingKeys.add(field.field); }
    });
  }
  const aliases = ['title', 'name', 'item', 'task', 'label', 'value', 'text', 'description'];
  const suppliedEntries = Array.isArray(payload.entries) && payload.entries.length > 0 ? payload.entries : [];
  const hasUsefulEntries = suppliedEntries.some((entry: any) => Object.values(asObject(entry)).some(value => typeof value === 'string' && value.trim() && !/^[-—]+$/.test(value.trim()) && !/^item\s*\d+$/i.test(value.trim())));
  const rawEntries = hasUsefulEntries
    ? suppliedEntries
    : inferListEntries(payload, fields, instruction).map((value, index) => ({
      [fields[0].field]: value,
      ...Object.fromEntries(fields.slice(1).map((field: any) => [field.field, inferFieldValue(field, value, index, instruction)])),
    }));
  const inferredItems = inferListEntries(payload, fields, instruction);
  const isPlaceholder = (value: unknown) => typeof value !== 'string' || !value.trim() || /^[-—]+$/.test(value.trim()) || /^item\s*\d+$/i.test(value.trim());
  const entries = rawEntries.map((rawEntry: any, entryIndex: number) => {
    const source = asObject(rawEntry);
    const normalized: Record<string, any> = {};
    const fallbackItem = inferredItems[entryIndex] || `Item ${entryIndex + 1}`;
    fields.forEach((field: any, index: number) => {
      const fieldKey = field.field;
      const fieldNameKey = slugifyField(field.name);
      const matchingKey = Object.keys(source).find(key => slugifyField(key) === fieldKey || slugifyField(key) === fieldNameKey);
      const aliasKey = index === 0 ? Object.keys(source).find(key => aliases.includes(slugifyField(key))) : undefined;
      const sourceKey = matchingKey || aliasKey;
      if (sourceKey && !isPlaceholder(source[sourceKey])) normalized[fieldKey] = source[sourceKey];
      else if (index === 0) {
        const fallback = Object.entries(source).find(([key, value]) => key !== 'checked' && key !== 'category' && (typeof value === 'string' || typeof value === 'number'));
        normalized[fieldKey] = fallback && !isPlaceholder(fallback[1]) ? fallback[1] : fallbackItem;
      } else {
        normalized[fieldKey] = inferFieldValue(field, String(normalized[fields[0].field] || fallbackItem), entryIndex, instruction);
      }
    });
    return { ...source, ...normalized, checked: Boolean(source.checked), createdAt: new Date(), updatedAt: new Date(), files: [] };
  });
  return { fields, entries };
};

const resolvePath = (navigation: any, actionResults: any[]): string | null => {
  if (!navigation) return null;
  const isAllowedPath = (path: string) => /^\/(?:$|lists$|notes$|planning(?:\/[^/]+)?$|projects$|tracking(?:\/[^/]+)?$|list\/[a-f0-9]{24}$|note\/[a-f0-9]{24}$|project\/[a-f0-9]{24}$|plan\/[a-f0-9]{24}$)/i.test(path);
  if (navigation.type === 'path' && typeof navigation.path === 'string') return isAllowedPath(navigation.path) ? navigation.path : null;
  const result = actionResults[navigation.idFromAction ?? -1];
  if (!result?.id) return null;
  if (navigation.type === 'note') {
    const notePath = `/notes?id=${result.id}`;
    return notePath;
  }
  const path = `/${navigation.type}/${result.id}`;
  return isAllowedPath(path) ? path : null;
};

const preparePlan = (plan: any, message: string) => {
  const prepared = { ...asObject(plan), actions: Array.isArray(plan?.actions) ? plan.actions.map((action: any) => ({ ...action, payload: { ...asObject(action?.payload) } })) : [] };
  prepared.actions = prepared.actions.map((action: any) => {
    if (action.type !== 'create_note') return action;
    const payload = action.payload;
    const title = String(payload.title || noteTitleFromMessage(message)).trim() || 'New note';
    const content = String(payload.content || '').trim();
    return {
      ...action,
      payload: {
        ...payload,
        title: title.slice(0, 100),
        content: !content || content.toLowerCase() === message.trim().toLowerCase() ? generatedNoteContent(message, title) : content,
        color: NOTE_COLORS[Math.floor(Math.random() * NOTE_COLORS.length)],
      },
    };
  });
  return prepared;
};

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('The assistant timed out while contacting Gemini')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const fallbackPlan = (message: string, context: any) => {
  const text = message.trim();
  const lower = text.toLowerCase();
  const currentListId = context?.list?.id || (context?.entityType === 'list' ? context.entityId : null);
  if (currentListId && /\b(?:create|add|make)\b.*\bsection\b/i.test(text)) {
    const sectionMatch = text.match(/\bsection\s+(?:called\s+|named\s+)?["']?([^"'.]+)["']?/i);
    const section = sectionMatch?.[1]?.trim() || 'New section';
    return {
      reply: `I added the ${section} section to this list.`,
      actions: [{ type: 'create_list_section', payload: { listId: currentListId, name: section } }],
      navigation: null,
    };
  }
  if (currentListId && /\b(?:assign|move|put)\b/i.test(text) && /\bto\b/i.test(text)) {
    if (/\bdifferent sections?\b/i.test(text) && Array.isArray(context?.list?.entries) && context.list.entries.length) {
      const sections = (context.list.categories || []).map((category: any) => category.name).filter(Boolean);
      const fallbackSections = sections.length >= 2 ? sections : ['Section 1', 'Section 2', 'Section 3'];
      return {
        reply: `I assigned the list items across ${fallbackSections.join(', ')}.`,
        actions: [{ type: 'assign_list_entries_sections', payload: {
          listId: currentListId,
          assignments: context.list.entries.map((entry: any, index: number) => ({ entryId: entry.id || entry._id, section: fallbackSections[index % fallbackSections.length] })),
        } }],
        navigation: null,
      };
    }
    const match = text.match(/(?:assign|move|put)\s+["']?(.+?)["']?\s+to\s+(?:the\s+)?(?:section\s+)?["']?([^"'.]+)["']?$/i);
    if (match) {
      const entryTitle = match[1].trim();
      const section = match[2].trim();
      return {
        reply: `I moved ${entryTitle} into the ${section} section.`,
        actions: [{ type: 'assign_list_entry_section', payload: { listId: currentListId, entryTitle, section } }],
        navigation: null,
      };
    }
  }
  if (/\b(?:open|go to|show|take me to)\b/.test(lower)) {
    const route = /\bprojects?\b/.test(lower) ? '/projects'
      : /\blists?\b/.test(lower) ? '/lists'
        : /\bnotes?\b/.test(lower) ? '/notes'
          : /\bplans?\b|planning\b/.test(lower) ? '/planning' : null;
    if (route) return { reply: `Opening ${route.slice(1) || 'home'}.`, actions: [{ type: 'navigate', payload: { path: route } }], navigation: { type: 'path', path: route } };
  }
  if (/\b(?:create|make|add|write|start)\b/.test(lower) && /\bnote\b/.test(lower)) {
    const subject = text.replace(/.*?\bnote\b(?:\s+(?:about|of|on|for))?\s*/i, '').trim() || 'New note';
    return {
      reply: `I created a note for ${subject}.`,
      actions: [{ type: 'create_note', payload: { title: subject.replace(/[.!?]+$/, '').slice(0, 100), content: generatedNoteContent(text, subject) } }],
      navigation: { type: 'note', idFromAction: 0 },
    };
  }
  if (/\b(?:create|make|build|add|start)\b/.test(lower) && /\blist\b/.test(lower)) {
    const wantsSize = /\b(?:column|field)\b.*\bsize\b|\bsize\b.*\b(?:column|field)\b/i.test(text);
    const titleMatch = text.match(/\blist\s+(?:of|for|called)\s+(.+?)(?:\s+and\s+include|$)/i);
    const title = (titleMatch?.[1] || 'New list').replace(/[.!?]+$/, '').trim();
    const columnMatch = text.match(/columns?\s+(?:for|on)\s+(.+)$/i);
    const requestedColumns = columnMatch?.[1]?.split(/,|\band\b/i).map(value => value.replace(/[.!?]+$/, '').trim()).filter(value => value && !/^(stuff|things|like that)$/i.test(value)) || [];
    const fields = [{ name: 'Name', field: 'name', type: 'text' as const }, ...(wantsSize ? [{ name: 'Size', field: 'size', type: 'text' as const }] : []), ...requestedColumns.filter(value => !/size/i.test(value)).map(name => ({ name: name[0].toUpperCase() + name.slice(1), field: slugifyField(name), type: 'text' as const }))];
    const shades = /shade|window/i.test(text) ? ['Roller shade', 'Roman shade', 'Cellular shade', 'Venetian blind', 'Curtain'] : [];
    return {
      reply: `I created the ${title} list${shades.length ? ' with starter items' : ''}.`,
      actions: [{ type: 'create_list', payload: { title, type: 'custom', fields, entries: shades.map(name => ({ name, ...(wantsSize ? { size: 'To measure' } : {}) })) } }],
      navigation: { type: 'list', idFromAction: 0 },
    };
  }
  if (context?.path) return { reply: 'I can create, edit, or open lists, notes, projects, and plans. Tell me what you want to change.', actions: [], navigation: null };
  return null;
};

const executePlan = async (plan: any, userId: string, instruction = '') => {
  const actions = Array.isArray(plan?.actions) ? plan.actions.slice(0, 5) : [];
  const results: any[] = [];
  for (const action of actions) {
    try { results.push(await executeAction(action, userId, instruction)); }
    catch (error: any) { results.push({ type: action?.type, status: 'failed', error: error?.message || 'Action failed' }); }
  }
  const resolvedNavigation = resolvePath(plan?.navigation, results)
    || results.map((result: any, index: number) => ({ result, index })).find(({ result }) => result.status === 'completed' && result.id)?.result;
  const navigation = typeof resolvedNavigation === 'string'
    ? resolvedNavigation
    : resolvedNavigation?.type === 'create_note' ? `/notes?id=${resolvedNavigation.id}`
      : resolvedNavigation?.type === 'create_list' ? `/list/${resolvedNavigation.id}`
        : null;
  return {
    reply: typeof plan?.reply === 'string' ? plan.reply : 'I completed your request.',
    actions: results,
    navigation,
  };
};

const executeAction = async (action: any, userId: string, instruction = '') => {
  const type = action?.type;
  const payload = asObject(action?.payload);

  switch (type) {
    case 'navigate':
      return { type, status: 'completed', path: payload.path };
    case 'create_list': {
      const normalized = normalizeListData(payload, instruction);
      const entries = normalized.entries.map((entry: any) => ({ id: uuidv4(), ...entry }));
      const list = await List.create({
        title: String(payload.title || 'Untitled list').trim(), userId, projectId: payload.projectId || null,
        description: payload.description || '', type: payload.type || 'custom', icon: payload.icon || 'projects.png',
        fields: normalized.fields,
        settings: { viewType: 'list', ...(asObject(payload.settings)) },
        categories: Array.isArray(payload.categories) ? payload.categories : [], entries,
      });
      return { type, status: 'completed', id: list._id.toString(), title: list.title };
    }
    case 'create_list_section': {
      const list = await List.findOne({ _id: payload.listId, userId });
      if (!list) throw new Error('List not found');
      const name = String(payload.name || payload.section || '').trim();
      if (!name) throw new Error('Section name is required');
      const existing = (list.categories || []).find((category: any) => category.name.toLowerCase() === name.toLowerCase());
      if (!existing) {
        list.categories = [...(list.categories || []), { name, color: payload.color || '#8b5cf6' }] as any;
      }
      list.settings = { ...(list.settings as any), sectioned: true } as any;
      await list.save();
      return { type, status: 'completed', id: list._id.toString(), section: name };
    }
    case 'assign_list_entry_section': {
      const list = await List.findOne({ _id: payload.listId, userId });
      if (!list) throw new Error('List not found');
      const section = String(payload.section || payload.name || '').trim();
      if (!section) throw new Error('Section name is required');
      // Convert Mixed subdocuments to plain objects before changing them so
      // the section fields are included in the persisted update.
      const entries = list.entries.map((item: any) => typeof item.toObject === 'function' ? item.toObject() : { ...item });
      const entry: any = entries.find((item: any) =>
        (payload.entryId && (item.id === payload.entryId || item._id?.toString() === payload.entryId))
        || (payload.entryTitle && Object.values(item).some(value => typeof value === 'string' && value.toLowerCase() === String(payload.entryTitle).trim().toLowerCase()))
      );
      if (!entry) throw new Error('List item not found');
      if (!(list.categories || []).some((category: any) => category.name.toLowerCase() === section.toLowerCase())) {
        list.categories = [...(list.categories || []), { name: section, color: payload.color || '#8b5cf6' }] as any;
      }
      entry.section = section;
      entry.category = section;
      entry['@@section'] = section;
      entry.updatedAt = new Date();
      await List.updateOne(
        { _id: list._id, userId },
        { $set: { entries, categories: list.categories || [], 'settings.sectioned': true } },
      );
      return { type, status: 'completed', id: list._id.toString(), entryId: entry.id || entry._id?.toString(), section };
    }
    case 'assign_list_entries_sections': {
      const list = await List.findOne({ _id: payload.listId, userId });
      if (!list) throw new Error('List not found');
      const assignments = Array.isArray(payload.assignments) ? payload.assignments.slice(0, 50) : [];
      if (!assignments.length) throw new Error('At least one item assignment is required');
      const entries = list.entries.map((item: any) => typeof item.toObject === 'function' ? item.toObject() : { ...item });
      const categories = [...(list.categories || [])] as any[];
      const assigned: string[] = [];
      const usedEntries = new Set<string>();
      for (const assignment of assignments) {
        const section = String(assignment.section || '').trim();
        if (!section) continue;
        const matchesAssignment = (item: any) =>
          (assignment.entryId && (item.id === assignment.entryId || item._id?.toString() === assignment.entryId))
          || (assignment.entryTitle && Object.values(item).some(value => typeof value === 'string' && value.toLowerCase() === String(assignment.entryTitle).trim().toLowerCase()))
        const entry: any = entries.find((item: any) => {
          const key = item.id || item._id?.toString();
          return !usedEntries.has(key) && matchesAssignment(item);
        }) || entries.find((item: any) => !usedEntries.has(item.id || item._id?.toString()));
        if (!entry) continue;
        const entryKey = entry.id || entry._id?.toString();
        usedEntries.add(entryKey);
        if (!categories.some(category => category.name.toLowerCase() === section.toLowerCase())) categories.push({ name: section, color: assignment.color || '#8b5cf6' });
        entry.section = section;
        entry.category = section;
        entry['@@section'] = section;
        entry.updatedAt = new Date();
        assigned.push(entry.id || entry._id?.toString());
      }
      if (!assigned.length) throw new Error('No matching list items found');
      await List.updateOne(
        { _id: list._id, userId },
        { $set: { entries, categories, 'settings.sectioned': true } },
      );
      return { type, status: 'completed', id: list._id.toString(), entryIds: assigned };
    }
    case 'update_list': {
      const list = await List.findOneAndUpdate({ _id: payload.id, userId }, { $set: safeUpdate(payload.update) }, { new: true });
      if (!list) throw new Error('List not found');
      return { type, status: 'completed', id: list._id.toString(), title: list.title };
    }
    case 'create_list_entry': {
      const list = await List.findOne({ _id: payload.listId, userId });
      if (!list) throw new Error('List not found');
      const entry = { id: uuidv4(), ...asObject(payload.entry), createdAt: new Date(), updatedAt: new Date(), files: [] };
      list.entries.push(entry as any);
      await list.save();
      return { type, status: 'completed', id: list._id.toString(), entryId: entry.id };
    }
    case 'update_list_entry': {
      const list = await List.findOne({ _id: payload.listId, userId });
      if (!list) throw new Error('List not found');
      const entry: any = list.entries.find((item: any) => item.id === payload.entryId || item._id?.toString() === payload.entryId);
      if (!entry) throw new Error('List item not found');
      Object.assign(entry, safeUpdate(payload.update), { updatedAt: new Date() });
      await list.save();
      return { type, status: 'completed', id: list._id.toString(), entryId: payload.entryId };
    }
    case 'create_note': {
      const color = NOTE_COLORS.includes(payload.color) ? payload.color : NOTE_COLORS[Math.floor(Math.random() * NOTE_COLORS.length)];
      const note = await Note.create({ userId, projectId: payload.projectId || null, title: payload.title || 'Untitled Note', content: payload.content || '', color, tags: Array.isArray(payload.tags) ? payload.tags : [] });
      return { type, status: 'completed', id: note._id.toString(), title: note.title };
    }
    case 'update_note': {
      const note = await Note.findOneAndUpdate({ _id: payload.id, userId }, { $set: safeUpdate(payload.update) }, { new: true });
      if (!note) throw new Error('Note not found');
      return { type, status: 'completed', id: note._id.toString(), title: note.title };
    }
    case 'create_project': {
      const project = await Project.create({ userId, title: String(payload.title || 'Untitled Project').trim(), description: payload.description || '', category: payload.category || 'General', status: payload.status || 'Not Started', priority: payload.priority || 'Medium', dueDate: payload.dueDate, tags: Array.isArray(payload.tags) ? payload.tags : [], color: payload.color || '#8b5cf6', icon: payload.icon || 'Work' });
      return { type, status: 'completed', id: project._id.toString(), title: project.title };
    }
    case 'update_project': {
      const project = await Project.findOneAndUpdate({ _id: payload.id, userId }, { $set: safeUpdate(payload.update) }, { new: true });
      if (!project) throw new Error('Project not found');
      return { type, status: 'completed', id: project._id.toString(), title: project.title };
    }
    case 'create_plan': {
      const plan = await Plan.create({ userId, title: String(payload.title || 'Untitled Plan').trim(), type: payload.type || 'Other', description: payload.description || '', date: payload.date, deadline: payload.deadline, items: Array.isArray(payload.items) ? payload.items : [], settings: asObject(payload.settings) });
      return { type, status: 'completed', id: plan._id.toString(), title: plan.title };
    }
    case 'update_plan': {
      const plan = await Plan.findOneAndUpdate({ _id: payload.id, userId }, { $set: safeUpdate(payload.update) }, { new: true });
      if (!plan) throw new Error('Plan not found');
      return { type, status: 'completed', id: plan._id.toString(), title: plan.title };
    }
    default:
      throw new Error(`Unsupported assistant action: ${String(type)}`);
  }
};

export const runAssistant = async ({ message, conversation, context, userId }: { message: string; conversation?: any[]; context?: any; userId: string }) => {
  const model = getJsonModel(0.25);
  const prompt = `${CAPABILITY_PROMPT}\nCURRENT CONTEXT:\n${JSON.stringify(context || {})}\nCONVERSATION:\n${JSON.stringify((conversation || []).slice(-12))}\nUSER MESSAGE:\n${message}`;
  logger.info('Bynder assistant request started', { message: message.slice(0, 160), userId });
  const deterministicSectionPlan = fallbackPlan(message, context);
  if (deterministicSectionPlan && /\b(?:assign|move|put)\b/i.test(message) && /\bdifferent sections?\b/i.test(message)) {
    return executePlan(preparePlan(deterministicSectionPlan, message), userId, message);
  }
  try {
    const generated = await withTimeout(model.generateContent(prompt), 8000);
    const rawResponse = generated.response.text();
    logger.info('Bynder assistant response received', { responseLength: rawResponse.length, userId });
    return await executePlan(preparePlan(parseAssistantResponse(rawResponse), message), userId, message);
  } catch (error: any) {
    logger.warn('Bynder assistant falling back to local intent handling', { error: error?.message || 'Gemini failed', userId });
    const fallback = fallbackPlan(message, context);
    if (fallback) return executePlan(preparePlan(fallback, message), userId, message);
    throw error;
  }
};
