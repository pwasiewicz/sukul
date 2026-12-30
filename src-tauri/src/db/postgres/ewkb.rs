//! Parser PostGIS EWKB → WKT.

pub(super) fn ewkb_to_wkt(data: &[u8]) -> Option<String> {
    let mut r = EwkbReader::new(data);
    let (wkt, srid) = r.read_geometry(0)?;
    if let Some(srid) = srid {
        Some(format!("SRID={};{}", srid, wkt))
    } else {
        Some(wkt)
    }
}

struct EwkbReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> EwkbReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read_u8(&mut self) -> Option<u8> {
        if self.pos < self.data.len() {
            let v = self.data[self.pos];
            self.pos += 1;
            Some(v)
        } else {
            None
        }
    }

    fn read_u32(&mut self, le: bool) -> Option<u32> {
        if self.pos + 4 > self.data.len() {
            return None;
        }
        let b: [u8; 4] = self.data[self.pos..self.pos + 4].try_into().ok()?;
        self.pos += 4;
        Some(if le { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) })
    }

    fn read_f64(&mut self, le: bool) -> Option<f64> {
        if self.pos + 8 > self.data.len() {
            return None;
        }
        let b: [u8; 8] = self.data[self.pos..self.pos + 8].try_into().ok()?;
        self.pos += 8;
        Some(if le { f64::from_le_bytes(b) } else { f64::from_be_bytes(b) })
    }

    fn read_coord(&mut self, le: bool, dims: usize) -> Option<String> {
        let mut parts = Vec::with_capacity(dims);
        for _ in 0..dims {
            parts.push(format!("{}", self.read_f64(le)?));
        }
        Some(parts.join(" "))
    }

    fn read_coord_ring(&mut self, le: bool, dims: usize) -> Option<String> {
        let count = self.read_u32(le)? as usize;
        if count > 1_000_000 {
            return None;
        }
        let mut coords = Vec::with_capacity(count);
        for _ in 0..count {
            coords.push(self.read_coord(le, dims)?);
        }
        Some(coords.join(", "))
    }

    /// Zwraca (wkt_string, Option<srid>). SRID propagowany tylko z top-level geometry.
    fn read_geometry(&mut self, depth: usize) -> Option<(String, Option<u32>)> {
        if depth > 8 {
            return None;
        }

        let le = self.read_u8()? == 0x01;
        let type_int = self.read_u32(le)?;

        let has_srid = (type_int & 0x20000000) != 0;
        let has_z = (type_int & 0x80000000) != 0;
        let has_m = (type_int & 0x40000000) != 0;
        let geom_type = type_int & 0xFF;

        let srid = if has_srid {
            Some(self.read_u32(le)?)
        } else {
            None
        };

        let dims = 2 + has_z as usize + has_m as usize;

        let dim_suffix = match (has_z, has_m) {
            (true, true) => " ZM",
            (true, false) => " Z",
            (false, true) => " M",
            (false, false) => "",
        };

        let wkt = match geom_type {
            1 => {
                let coord = self.read_coord(le, dims)?;
                format!("POINT{}({})", dim_suffix, coord)
            }
            2 => {
                let coords = self.read_coord_ring(le, dims)?;
                format!("LINESTRING{}({})", dim_suffix, coords)
            }
            3 => {
                let ring_count = self.read_u32(le)? as usize;
                if ring_count > 10_000 {
                    return None;
                }
                let mut rings = Vec::with_capacity(ring_count);
                for _ in 0..ring_count {
                    rings.push(format!("({})", self.read_coord_ring(le, dims)?));
                }
                format!("POLYGON{}({})", dim_suffix, rings.join(", "))
            }
            4 | 5 | 6 | 7 => {
                let type_name = match geom_type {
                    4 => "MULTIPOINT",
                    5 => "MULTILINESTRING",
                    6 => "MULTIPOLYGON",
                    _ => "GEOMETRYCOLLECTION",
                };
                let count = self.read_u32(le)? as usize;
                if count > 100_000 {
                    return None;
                }
                let mut geoms = Vec::with_capacity(count);
                for _ in 0..count {
                    let (sub_wkt, _) = self.read_geometry(depth + 1)?;
                    geoms.push(sub_wkt);
                }
                format!("{}{}({})", type_name, dim_suffix, geoms.join(", "))
            }
            _ => return None,
        };

        Some((wkt, srid))
    }
}
