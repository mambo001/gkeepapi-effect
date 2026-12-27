"""Imports the real Python gkeepapi without its network dependencies."""
import sys
import types


def load(upstream_src):
    # gkeepapi imports these at module load. Nothing here makes a request.
    gpsoauth = types.ModuleType("gpsoauth")
    requests = types.ModuleType("requests")
    requests.Session = lambda: types.SimpleNamespace(headers={})
    requests.Response = object
    sys.modules["gpsoauth"] = gpsoauth
    sys.modules["requests"] = requests
    sys.path.insert(0, upstream_src)
    import gkeepapi

    return gkeepapi
