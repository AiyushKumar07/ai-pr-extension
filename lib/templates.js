// PR description templates shared by the popup (UI) and background (prompt).

export const BUILT_IN_TEMPLATES = {
  default: {
    name: 'Default (Comprehensive)',
    mandatory: ['Purpose', 'Key Files Changed', 'Summary of Changes', 'Notes'],
    optional: ['Approach', 'Bug Fixes', 'Refactoring', 'Chores', 'Testing'],
  },
  minimal: {
    name: 'Minimal (Quick)',
    mandatory: ['Summary', 'Changes'],
    optional: ['Screenshots', 'Checklist'],
  },
};

export const TEMPLATE_NAME_MAX = 30;
export const TEMPLATE_NAME_MIN = 3;

export function resolveTemplate(selectedId, customTemplates = {}) {
  return (
    BUILT_IN_TEMPLATES[selectedId] ||
    customTemplates[selectedId] ||
    BUILT_IN_TEMPLATES.default
  );
}

/** Parses "**Field" (mandatory) and "#Field" (optional) lines. */
export function parseTemplateFields(text) {
  const mandatory = [];
  const optional = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('**')) {
      const name = line.slice(2).trim();
      if (name) mandatory.push(name);
    } else if (line.startsWith('#')) {
      const name = line.slice(1).trim();
      if (name) optional.push(name);
    }
  }
  return { mandatory, optional };
}

export function templateToText(template) {
  return [
    ...template.mandatory.map(f => `**${f}`),
    ...template.optional.map(f => `#${f}`),
  ].join('\n');
}
