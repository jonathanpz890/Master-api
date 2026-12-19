import mongoose from 'mongoose-bynder';
import { Note } from '../db/models/Note.model.js';
import { Project } from '../db/models/Project.model.js';
import { Plan } from '../db/models/Plan.model.js';
import { createPlan, calculateProgress } from '../services/planServices.js';
import { readFileSync } from 'node:fs';
import { decode } from 'html-entities';
const safe = (s) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/\r?\n/g, '<br>');
const result = (doc) => doc && { id: String(doc._id), title: doc.title };
const match = (query) =>
  query ? { title: { $regex: query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } } : {};
export async function connect() {
  const userId = process.env.BYNDER_MCP_OWNER_ID || readFileSync('data/bynder-mcp/owner', 'utf8').trim();
  if (!/^[a-f0-9]{24}$/i.test(userId) || !process.env.BYNDER_MONGO_URI)
    throw Error('Missing owner or database');
  await mongoose.connect(process.env.BYNDER_MONGO_URI, {
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 8000,
  });
  if (
    !(await mongoose.connection.db
      .collection('users')
      .findOne({ _id: new mongoose.Types.ObjectId(userId) }, { projection: { _id: 1 } }))
  )
    throw Error('Unknown owner');
  return userId;
}
export function repository(userId) {
  const recent = (model, query, fields, extra = {}) =>
    model
      .find({ userId, ...extra, ...match(query) }, fields)
      .sort({ updatedAt: -1 })
      .limit(30)
      .maxTimeMS(4000)
      .lean();
  const note = (noteId) => Note.findOne({ _id: noteId, userId, archived: false });
  return {
    list_projects: ({ query }) => recent(Project, query, 'title priority status dueDate'),
    find_notes: ({ query }) => recent(Note, query, 'title updatedAt projectId', { archived: false }),
    async read_note({ noteId }) {
      const doc = await note(noteId);
      if (!doc) return null;
      const content = decode(
        doc.content.replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n').replace(/<[^>]*>/g, ''),
      );
      return { ...result(doc), content: content.slice(0, 30000), truncated: content.length > 30000 };
    },
    async create_note({ title, content, projectId }) {
      if (projectId && !(await Project.exists({ _id: projectId, userId }))) return null;
      return result(
        await Note.create({ userId, title, content: safe(content), projectId: projectId || null }),
      );
    },
    async append_note({ noteId, content }) {
      const doc = await note(noteId);
      if (!doc) return null;
      return result(
        await Note.findOneAndUpdate(
          { _id: noteId, userId, archived: false, updatedAt: doc.updatedAt, content: doc.content },
          { $set: { content: doc.content + '<br>' + safe(content) } },
          { returnDocument: 'after', runValidators: true },
        ),
      );
    },
    find_plans: ({ query }) => recent(Plan, query, 'title type status date deadline progress'),
    async create_life_plan({ title, vision, deadline, milestones = [] }) {
      return result(
        await createPlan(userId, {
          title,
          type: 'Life Plan',
          deadline,
          data: { vision, milestones: milestones.map((title) => ({ title })) },
        }),
      );
    },
    async add_plan_task({ planId, title, date }) {
      const plan = await Plan.findOne({ _id: planId, userId, type: 'Trip', status: 'active' });
      if (!plan) return null;
      plan.items.push({ title, type: 'task', date, checked: false });
      plan.progress = calculateProgress(plan);
      return result(await plan.save());
    },
  };
}
