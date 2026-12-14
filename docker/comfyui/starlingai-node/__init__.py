"""StarlingAI's own workflows for this ComfyUI, for models no official template uses yet.

No nodes: ComfyUI lists the files in example_workflows/ at /workflow_templates and serves them
at /api/workflow_templates/starlingai/. The comfyui_* tools offer each one as template:<name>,
and the editor shows them among its templates. Each file says what it is in extra.template
(title, description, category, models), and its loaders name their files in properties.models,
which is how the tools tell whether it runs here.
"""

NODE_CLASS_MAPPINGS = {}
