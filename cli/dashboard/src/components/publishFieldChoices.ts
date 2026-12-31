type Values = Record<string, string>;

export const platformLabels = {github:"GitHub", gitlab:"GitLab"};
const publicInstance: Values = {github:"https://github.com", gitlab:"https://gitlab.com"};

/** Apply dependent fields only on confirmation. Never retarget an entered token. */
export function stagePublishField(values:Values, field:string, value:string):Values {
  const next = {...values, [field]:value};
  if (values[field] === value) return next;
  if (field === "kind" && (!values.instance || values.instance === publicInstance[values.kind])) {
    next.instance = publicInstance[value] ?? "";
  }
  if ((field === "kind" || field === "instance") && "token" in next) next.token = "";
  if (field === "reference_kind") next.reference_id = "";
  return next;
}
