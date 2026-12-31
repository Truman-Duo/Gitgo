"""Local operator commands for the project's memory directories."""
import argparse
import json
from pathlib import Path

from backend.core.application.services import ApplicationServices, OperationError


def main(argv=None):
    parser = argparse.ArgumentParser(prog="gitgo memory-domain", description="管理项目的记忆读取域和逐文件模型权限")
    parser.add_argument("project", help="已登记的 Gitgo 项目名")
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("list", help="显示域目录、顺序和当前外发许可")
    register = commands.add_parser("register", help="为本项目登记一个本地只读目录")
    register.add_argument("domain")
    register.add_argument("root", type=Path)
    register.add_argument("--order", type=int, default=100)
    commands.add_parser("revoke", help="撤回外部域及其文件许可").add_argument("domain")
    for action, help_text in (("files", "按索引顺序列出文件"), ("open", "在本机查看文件及版本"),
                              ("allow", "审阅文件，许可指定模型读取这个版本"),
                              ("deny", "撤回这个文件的模型读取许可")):
        command = commands.add_parser(action, help=help_text)
        command.add_argument("domain")
        if action == "files":
            command.add_argument("--directory", default=".")
        else:
            command.add_argument("path")
        if action in {"allow", "deny"}:
            command.add_argument("--provider", help="Provider ID，默认采用当前服务")
    args = parser.parse_args(argv)
    app = ApplicationServices()

    def show(value):
        print(json.dumps(value, ensure_ascii=False, indent=2))

    try:
        app.invoke("experience.list", {"project": args.project, "limit": 1})
        project = next(p for p in app.project_list() if p["name"] == args.project)
        scope = {"project": args.project, "expected_project_id": project["project_id"]}

        def call(name, **kwargs):
            return app.invoke("experience." + name, {**scope, **kwargs})

        current = call("domains.list")
        if args.action == "list":
            result = current
        elif args.action == "register":
            result = call("domains.register", domain_id=args.domain, root=str(args.root.absolute()),
                          order=args.order, expected_revision=current["revision"])
        elif args.action == "revoke":
            result = call("domains.revoke", domain_id=args.domain, expected_revision=current["revision"])
        elif args.action == "files":
            result = call("files.list", domain_id=args.domain, directory=args.directory)
        elif args.action == "open":
            result = call("files.open", domain_id=args.domain, path=args.path)
        else:
            routes = app.invoke("provider.status")
            target = args.provider or routes["active_provider"]
            if args.action == "allow":
                doc = call("files.open", domain_id=args.domain, path=args.path)
                provider = next((p for p in routes["providers"] if p["id"] == target), None)
                if not provider:
                    parser.exit(2, "请选择已配置的 Provider。\n")
                ref = {k: doc[k] for k in ("domain_id", "path", "file_id", "version")}
                ref.update(provider_id=target, provider_revision=provider["revision"])
                show({"project": args.project, **ref, "endpoint": provider["base_url"],
                      "model": provider["model_id"], "purpose": "model_read", "text": doc["text"]})
                if input("允许这个模型读取上面这个版本？[y/N] ").strip().casefold() != "y":
                    return
            else:
                grant = next((g for g in current["model_grants"] if g["domain_id"] == args.domain
                              and g["path"] == args.path and g["provider_id"] == target), None)
                if not grant:
                    parser.exit(2, "此文件对指定 Provider 没有已登记的许可。\n")
                ref = {k: v for k, v in grant.items() if k != "purpose"}
            result = call("domains.egress", **ref, allow=args.action == "allow", expected_revision=current["revision"])
        show(result)
    except OperationError as exc:
        parser.exit(1, f"{exc.code}: {exc}\n")
    except EOFError:
        parser.exit(1, "未收到确认。\n")


if __name__ == "__main__":
    main()
