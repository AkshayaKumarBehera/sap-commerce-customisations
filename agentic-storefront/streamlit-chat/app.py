"""Streamlit chat client for the agent service (POST /api/chat, SSE stream)."""
import json
import os

import requests
import streamlit as st

ENDPOINT = os.environ.get("AGENT_ENDPOINT", "http://localhost:8787")

st.set_page_config(page_title="Storefront assistant", page_icon="🛒")
st.title("Storefront assistant")

st.session_state.setdefault("session_id", None)
st.session_state.setdefault("history", [])  # [{"role", "text", "blocks"}]


def render_products(products):
    cols = st.columns(min(len(products), 3) or 1)
    for i, p in enumerate(products):
        with cols[i % len(cols)]:
            if p.get("image"):
                st.image(p["image"], use_container_width=True)
            st.markdown(f"**{p['name']}**")
            meta = " · ".join(str(x) for x in (p.get("price"), p.get("stockStatus")) if x)
            if meta:
                st.caption(meta)
            if p.get("rating") is not None:
                st.caption(f"★ {p['rating']} ({p.get('reviews', 0)})")


def render_block(b):
    t = b.get("type")
    if t == "product_list":
        if b.get("title"):
            st.subheader(b["title"])
        render_products(b["products"])
    elif t == "product_detail":
        render_products([b["product"]])
        st.table({s["name"]: s["value"] for s in b["specs"]})
    elif t == "comparison":
        render_products(b["products"])
        names = [p["name"] for p in b["products"]]
        st.table([{"": r["attribute"], **dict(zip(names, r["values"]))} for r in b["rows"]])
    elif t == "stores":
        if b.get("title"):
            st.subheader(b["title"])
        st.table(b["stores"])


for m in st.session_state.history:
    with st.chat_message(m["role"]):
        st.markdown(m["text"])
        for b in m["blocks"]:
            render_block(b)

if prompt := st.chat_input("Ask about products…"):
    st.session_state.history.append({"role": "user", "text": prompt, "blocks": []})
    with st.chat_message("user"):
        st.markdown(prompt)

    with st.chat_message("assistant"):
        status = st.empty()
        out = st.empty()
        blocks_area = st.container()
        text, blocks = "", []
        try:
            with requests.post(
                f"{ENDPOINT}/api/chat",
                json={k: v for k, v in {"sessionId": st.session_state.session_id, "message": prompt}.items() if v},
                stream=True,
                timeout=120,
            ) as r:
                if r.status_code != 200:
                    text = f"Agent service returned {r.status_code}: {r.text}"
                else:
                    for line in r.iter_lines(decode_unicode=True):
                        if not line or not line.startswith("data: "):
                            continue
                        e = json.loads(line[6:])
                        k = e["type"]
                        if k == "session":
                            st.session_state.session_id = e["sessionId"]
                        elif k == "text":
                            text += e["delta"]
                            out.markdown(text + "▌")
                        elif k == "tool":
                            status.caption(f"🔧 {e['name']} ({e['status']})")
                        elif k == "ui":
                            b = e["block"]
                            if b.get("slot"):  # later block with same slot replaces earlier one
                                blocks = [x for x in blocks if x.get("slot") != b["slot"]]
                            blocks.append(b)
                        elif k == "notice":
                            text += f"\n\n_{e['text']}_"
                        elif k == "error":
                            text += f"\n\n⚠️ {e['message']}"
        except requests.RequestException as ex:
            text = f"Could not reach the agent service at {ENDPOINT}: {ex}"
        status.empty()
        out.markdown(text)
        with blocks_area:
            for b in blocks:
                render_block(b)

    st.session_state.history.append({"role": "assistant", "text": text, "blocks": blocks})
