"""Create the visualizer's static surface catalogue from IDEA's public storefront export."""
import argparse
import hashlib
import json
import re
from pathlib import Path

STORE_URL = "https://idea-dh.com/products"


def make_catalogue(bundle: str, cache: dict[str, str], deployed_faces: set[str]):
    products = []
    seen = set()
    for match in re.finditer(r"""JSON\.parse\('(?=\[\{"id":)""", bundle):
        records, _ = json.JSONDecoder().raw_decode(bundle[match.end():])
        if not records or "tiles" not in records[0] or "size" not in records[0]:
            continue
        for row in records:
            item_id = row["id"]
            dimensions = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(?:cm)?\s*", row["size"], re.I)
            face = row["tiles"][0] if row["tiles"] else None
            if not dimensions or not face or item_id in seen:
                raise ValueError(f"Missing or duplicate material details for {item_id}")
            filename = hashlib.sha256(face.encode("utf-8")).hexdigest()[:24] + ".jpg"
            path = f"/images/material-faces/{filename}"
            if cache.get(item_id) != path or filename not in deployed_faces:
                raise ValueError(f"No verified first tile image on the IDEA domain for {item_id}")
            if not any(t in {"Floor", "Wall", "Outdoor - Floor", "Outdoor - Wall"} for t in row["types"]):
                raise ValueError(f"No application type for {item_id}")
            seen.add(item_id)
            products.append({
                "id": item_id, "name": row["name"], "size": row["size"], "texture": row["texture"],
                "category": "ceramics", "brand": "Art Ceramic", "types": row["types"],
                "dimensionsCm": [float(n) for n in dimensions.groups()],
                "image": path, "tiles": [path],
            })
    if seen != set(cache):
        raise ValueError("The published storefront records do not match the verified IDEA face cache")
    products.sort(key=lambda item: (item["name"].casefold(), item["id"]))
    return {"source": STORE_URL, "count": len(products), "items": products}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for variable in ("bundle", "face_cache", "face_list", "output"):
        parser.add_argument(variable, type=Path)
    args = parser.parse_args()
    catalogue = make_catalogue(
        args.bundle.read_text(encoding="utf-8-sig"),
        json.loads(args.face_cache.read_text(encoding="utf-8-sig")),
        set(args.face_list.read_text(encoding="utf-8-sig").splitlines()),
    )
    args.output.write_text(json.dumps(catalogue, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"{catalogue['count']} products from {STORE_URL}")


if __name__ == "__main__":
    main()
