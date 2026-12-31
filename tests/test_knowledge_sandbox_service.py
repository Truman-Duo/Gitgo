"""Knowledge observations use trusted state, never native state credentials."""
from types import SimpleNamespace
import os
import pytest
from backend.core.knowledge import harvest
from backend.core.tools.runner import handler_bindings


def test_native_registry_cannot_execute_legacy_harvest():
    from backend.core.loop.capabilities import CapabilityProfiles

    assert 'lesson_harvest' not in handler_bindings()
    assert all('lesson_harvest' not in CapabilityProfiles.get(profile).tool_names
               for profile in CapabilityProfiles.ids())


def test_git_discovery_uses_existing_protected_git(monkeypatch,tmp_path_factory):
    from backend.core.loop.worktree import AgentWorktreeManager
    calls=[]; signals=[]
    monkeypatch.setattr(AgentWorktreeManager,'_run',lambda root,args,**kw: calls.append((root,args,kw)) or SimpleNamespace(returncode=0,stdout=b'abc fix: adapter\nM adapter.py\n',stderr=b''))
    monkeypatch.setattr(harvest,'capture_signal',lambda kind,detail,project,**kw: signals.append((kind,detail)))
    result=harvest._harvest_from_git_log(tmp_path_factory,'p')
    assert len(calls)==1 and calls[0][1][:2]==['git','log']
    assert signals[0][0]=='vcs_observation'
    assert result['state']=='completed'


def test_document_discovery_rejects_linked_input(monkeypatch,tmp_path_factory):
    secret=tmp_path_factory/'outside.txt';secret.write_text('synthetic outside content',encoding='utf8')
    ws=tmp_path_factory/'workspace';ws.mkdir();os.link(secret,ws/'CLAUDE.md')
    signals=[]
    monkeypatch.setattr(harvest,'capture_signal',lambda kind,detail,project,**kw: signals.append((kind,detail)))
    result=harvest._harvest_from_claude_md(ws,'p')
    assert not any(kind=='document_observation' for kind,detail in signals)
    assert any(kind=='discovery_unavailable' for kind,detail in signals)
    assert result['state']=='unavailable'


def test_git_discovery_failure_is_explicit_and_never_retries_unprotected(tmp_path_factory,monkeypatch):
    from backend.core.loop.worktree import AgentWorktreeManager,WorktreeError
    calls=[];signals=[]
    def blocked(*a,**kw):calls.append(a);raise WorktreeError('GIT_BOUNDARY_UNAVAILABLE: no protected backend')
    monkeypatch.setattr(AgentWorktreeManager,'_run',blocked)
    monkeypatch.setattr(harvest,'capture_signal',lambda kind,detail,project,**kw: signals.append((kind,detail)))
    result=harvest._harvest_from_git_log(tmp_path_factory,'p')
    assert len(calls)==1 and result['state']=='unavailable'
    assert signals[0][0]=='discovery_unavailable'


@pytest.mark.skipif(os.name!='nt',reason='Windows protected Git backend')
def test_real_git_observation_and_missing_include_fail_closed(tmp_path_factory,monkeypatch):
    import subprocess
    ws=tmp_path_factory/'repo';ws.mkdir()
    def git(*args):
        r=subprocess.run(['git',*args],cwd=ws,capture_output=True,timeout=20)
        assert r.returncode==0,r.stderr
    git('init');git('config','user.name','Synthetic');git('config','user.email','synthetic@invalid.local')
    (ws/'adapter.py').write_text('pass',encoding='utf8')
    git('add','.');git('-c','commit.gpgSign=false','commit','-m','fix: synthetic adapter')
    signals=[]
    monkeypatch.setattr(harvest,'capture_signal',lambda kind,detail,project,**kw:signals.append((kind,detail)))
    report=harvest._harvest_from_git_log(ws,'p')
    assert report['state']=='completed' and signals[0][0]=='vcs_observation'
    assert 'adapter.py' in signals[0][1]['changes']
    signals.clear()
    git('config','include.path',str(tmp_path_factory/'missing.conf'))
    report=harvest._harvest_from_git_log(ws,'p')
    assert report['state']=='unavailable' and [kind for kind,detail in signals]==['discovery_unavailable']


def test_absent_source_document_differs_from_failed_source(tmp_path_factory,monkeypatch):
    signals=[]
    monkeypatch.setattr(harvest,'capture_signal',lambda *args,**kw:signals.append(args))
    assert harvest._harvest_from_claude_md(tmp_path_factory,'p')=={'state':'absent','has_observation':False}
    assert not signals
