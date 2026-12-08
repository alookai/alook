import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { BlogImageZoom } from "../../../web/blog/src/components/blog/blog-image-zoom";

const meta = {
  title: "Blog/Image Zoom",
  component: BlogImageZoom,
} satisfies Meta<typeof BlogImageZoom>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: {
    alt: "Example diagram",
    children: <img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='800' height='400'%3E%3Crect width='800' height='400' fill='%23dce9d5'/%3E%3C/svg%3E" width={800} height={400} alt="Example diagram" />,
  },
};
