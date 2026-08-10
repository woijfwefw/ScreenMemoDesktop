use image::RgbaImage;
use image_hasher::{HashAlg, Hasher, HasherConfig, ImageHash};

/// 感知哈希去重：画面没有实质变化就不落盘（省存储、省 OCR）。
pub struct FrameDeduper {
    hasher: Hasher,
    last: Option<ImageHash>,
    threshold: u32,
}

impl FrameDeduper {
    /// threshold 为汉明距离阈值：16x16 Gradient 哈希（256 bit）下，
    /// 小于等于该值视为"同一画面"。
    pub fn new(threshold: u32) -> Self {
        Self {
            hasher: HasherConfig::new()
                .hash_alg(HashAlg::Gradient)
                .hash_size(16, 16)
                .to_hasher(),
            last: None,
            threshold,
        }
    }

    /// 运行中调整阈值（配置热重载用）；保留上一帧哈希，立即按新阈值判定。
    pub fn set_threshold(&mut self, threshold: u32) {
        self.threshold = threshold;
    }

    /// 返回 true 表示画面相对上一帧发生了变化，应当记录。
    pub fn changed(&mut self, img: &RgbaImage) -> bool {
        let hash = self.hasher.hash_image(img);
        let changed = match &self.last {
            Some(prev) => prev.dist(&hash) > self.threshold,
            None => true,
        };
        if changed {
            self.last = Some(hash);
        }
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn solid(w: u32, h: u32, c: [u8; 4]) -> RgbaImage {
        RgbaImage::from_pixel(w, h, Rgba(c))
    }

    #[test]
    fn identical_frames_are_deduped() {
        let mut d = FrameDeduper::new(12);
        let a = solid(320, 200, [200, 200, 200, 255]);
        assert!(d.changed(&a), "第一帧永远算变化");
        assert!(!d.changed(&a.clone()), "同一画面应被去重");
    }

    #[test]
    fn different_frames_pass() {
        let mut d = FrameDeduper::new(12);
        assert!(d.changed(&solid(320, 200, [255, 255, 255, 255])));
        // 构造左右分明的另一画面
        let mut b = solid(320, 200, [255, 255, 255, 255]);
        for y in 0..200 {
            for x in 0..160 {
                b.put_pixel(x, y, Rgba([0, 0, 0, 255]));
            }
        }
        assert!(d.changed(&b), "内容剧变应视为新画面");
    }
}
